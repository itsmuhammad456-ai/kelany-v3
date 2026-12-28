import React, { useEffect, useRef, useState } from 'react';
import { MessageCircle, Mic, Send, X } from 'lucide-react';
import type { Lang, UserSession, RouteKey } from '../types';
import { getVoiceConsent, isVoiceInputAvailable, setVoiceConsent, startVoiceInput } from '../lib/voiceInput';
import { apiUrl, getStoredToken } from '../lib/api';
import { askAssistant, getSuggestedQuestions, sendAssistantFeedback, type AlertsRich, type ApprRich, type AssistantContext, type AuditRich, type AvailabilityRich, type BirthdayRich, type BriefingRich, type BuffetRich, type CashFlowForecastItem, type CashFlowForecastRich, type ChannelsRich, type CollectionsRich, type ComplaintRich, type CorpRich, type DishCostingRich, type FolioRich, type ForecastRich, type FxRich, type GuestCrmRich, type HousekeepingRich, type HousekeepingTaskItem, type HrEmployeeRow, type HrRich, type LaundryRich, type MoneyRich, type MonthComparisonFigures, type MonthComparisonRich, type OpsRich, type PoliceRich, type PriceRich, type PurchInvoiceRow, type PurchPoRow, type PurchasingRich, type ReconShiftRow, type ReviewReplyRich, type RoomPhotosRich, type SearchRich, type DocGuestRow, type DocRich, type PrepArrivalRow, type PrepRich, type ShareRich, type ShiftReconRich, type ShiftsRich, type SystemHelpRich, type TourBookingRow, type TourRich, type WeeklyDigestFigures, type WeeklyDigestMetric, type WeeklyDigestRich, type WhatsAppRich, type WorkOrderRich, type WorkOrderRow } from '../lib/assistant';

/**
 * «مساعد كيلاني» — popup chat window (NOT a side drawer).
 *
 * Floating overlay: rounded corners + shadow, positioned at the top-bar
 * end side (left in RTL, under the bell/user area). It never squeezes or
 * moves the page behind it. Only the message list scrolls; the header
 * and the input bar stay fixed. Open state lives in Layout (localStorage,
 * default closed); this component only renders the window.
 */

const FAILURE_LINE = 'لا أستطيع التأكد الآن — جرّب بعد دقيقة';

interface ChatMessage {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  sources?: string[];
  refused?: boolean;
  failed?: boolean;
  intent?: string;
  question?: string;
  rich?: AvailabilityRich | BriefingRich | CollectionsRich | AlertsRich | GuestCrmRich | HousekeepingRich | SystemHelpRich | ShiftsRich | ChannelsRich | BuffetRich | WhatsAppRich | PriceRich | MoneyRich | FolioRich | ForecastRich | SearchRich | OpsRich | ReviewReplyRich | FxRich | ApprRich | AuditRich | CorpRich | ShareRich | DocRich | PrepRich | BirthdayRich | ComplaintRich | PoliceRich | LaundryRich | TourRich | WorkOrderRich | HrRich | ShiftReconRich | PurchasingRich | DishCostingRich | MonthComparisonRich | CashFlowForecastRich | WeeklyDigestRich | RoomPhotosRich | null;
}

export interface BookingDraftTarget {
  checkIn: string;
  checkOut: string;
  roomId: number;
}

interface AssistantPanelProps {
  open: boolean;
  onClose: () => void;
  user: UserSession;
  lang: Lang;
  /** Open the booking wizard prefilled with a draft room + dates. */
  onOpenDraft?: (draft: BookingDraftTarget) => void;
  /** Open a page (alerts link) and close the panel. */
  onNavigate?: (route: RouteKey) => void;
  /** The page the user is standing on (v2: «الصفحة دي فيها إيه؟»). */
  currentRoute?: string;
  /** A question to ask once when the panel opens (e.g. the morning
      briefing notification) — sent once per nonce, then consumed. */
  initialQuestion?: { text: string; nonce: number } | null;
}

/**
 * An image behind the authenticated API (wave-3 item 22). An <img>
 * tag alone cannot send the Authorization header, so the bytes are
 * fetched with the Bearer token and turned into an object URL — the
 * same pattern as StayDocumentsModal. A missing file shows a plain
 * placeholder instead of a broken image.
 */
function AuthedImage({ url, alt, className }: { url: string; alt: string; className?: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading');
  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setState('loading');
    setSrc(null);
    const token = getStoredToken();
    fetch(apiUrl(url), { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      .then((r) => {
        if (!r.ok) throw new Error('image load failed');
        return r.blob();
      })
      .then((b) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(b);
        setSrc(objectUrl);
        setState('ok');
      })
      .catch(() => {
        if (!cancelled) setState('error');
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url]);
  if (state === 'error') {
    return (
      <div className={`flex items-center justify-center bg-slate-100 dark:bg-slate-800 text-slate-400 dark:text-slate-500 text-[11px] ${className ?? ''}`}>
        تعذر تحميل الصورة
      </div>
    );
  }
  if (!src) {
    return <div className={`animate-pulse bg-slate-200 dark:bg-slate-700 ${className ?? ''}`} />;
  }
  return <img src={src} alt={alt} loading="lazy" className={className} />;
}

/** Rich room-photos answer (wave-3 item 22): the room facts + its photo gallery. */
function RoomPhotosRichView({ rich }: { rich: RoomPhotosRich }) {
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2.5 py-2 bg-slate-50 dark:bg-slate-800 text-[12px] leading-snug">
          <span className="font-extrabold">غرفة {rich.roomNumber}</span>
          <span className="text-slate-600 dark:text-slate-300">
            {' '}— {rich.typeName} · {rich.floorName} · تسع {rich.capacity} {rich.capacity === 1 ? 'فرد' : 'أفراد'} · {rich.nightlyRate.toLocaleString('en-US')} {rich.currency} الليلة · {rich.status}
          </span>
        </div>
        {rich.hasPhotos ? (
          <div className="grid grid-cols-2 gap-1.5 p-1.5">
            {rich.photos.map((p, i) => (
              <AuthedImage
                key={`${rich.roomId}-${i}`}
                url={p.url}
                alt={`صورة غرفة ${rich.roomNumber} (${i + 1})`}
                className="w-full aspect-[4/3] object-cover rounded-lg"
              />
            ))}
          </div>
        ) : (
          <div className="px-2.5 py-2 text-[12px] text-slate-500 dark:text-slate-400">
            لسه مفيش صور مسجلة للغرفة دي.
          </div>
        )}
      </div>
    </div>
  );
}

/** Rich availability/group answer: distribution, what-if chip, alternative dates, draft. */
function AvailabilityRichView({
  rich,
  canCreateBooking,
  onOpenDraft,
  onClose,
  sending,
  send,
  copyDraft,
  copiedDraft,
  messageId
}: {
  rich: AvailabilityRich;
  canCreateBooking: boolean;
  onOpenDraft?: (draft: BookingDraftTarget) => void;
  onClose: () => void;
  sending: boolean;
  send: (text: string) => void;
  copyDraft: (id: number, text: string) => void;
  copiedDraft: number | null;
  messageId: number;
}) {
  const unplaced = rich.kind === 'group' ? rich.unplaced ?? 0 : 0;
  const placedCount = rich.kind === 'group' && rich.guests ? rich.guests - unplaced : 0;
  // Room photos (wave-3 item 22): a thumbnail column only when at
  // least one listed room actually has a photo.
  const anyPhotos = (rich.freeRooms ?? []).some((r) => r.photos && r.photos.length > 0);
  return (
    <div className="mt-2 space-y-2">
      {/* Verdict banner (v2) — when the group does not fit, the verdict
          sits ABOVE the distribution table and its «احجز» buttons, so it
          can never be buried under them. */}
      {rich.kind === 'group' && unplaced > 0 && (
        <div className="rounded-xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/40 px-2.5 py-2 text-[12px] leading-snug text-red-800 dark:text-red-200">
          <span className="font-extrabold">لا يناسب كاملًا — </span>
          يناسب {placedCount} من {rich.guests} فقط، و{unplaced} {unplaced === 1 ? 'فرد' : 'أفراد'} بلا غرفة في هذا التاريخ.
        </div>
      )}
      {/* The single room a one-room check named (wave-3 item 22) —
          shown with its photos even when it is NOT free (freeRooms
          only ever lists free rooms). */}
      {rich.checkedRoom && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
          <div className="px-2.5 py-2 bg-slate-50 dark:bg-slate-800 text-[12px] leading-snug">
            <span className="font-extrabold">غرفة {rich.checkedRoom.roomNumber}</span>
            <span className="text-slate-600 dark:text-slate-300">
              {' '}— {rich.checkedRoom.typeName} · {rich.checkedRoom.floorName} · تسع {rich.checkedRoom.capacity} {rich.checkedRoom.capacity === 1 ? 'فرد' : 'أفراد'} · {rich.checkedRoom.nightlyRate.toLocaleString('en-US')} {rich.currency} الليلة · {rich.checkedRoom.status}
            </span>
          </div>
          {rich.checkedRoom.photos.length > 0 ? (
            <div className="grid grid-cols-2 gap-1.5 p-1.5">
              {rich.checkedRoom.photos.map((url, i) => (
                <AuthedImage
                  key={`${rich.checkedRoom!.roomId}-${i}`}
                  url={url}
                  alt={`صورة غرفة ${rich.checkedRoom!.roomNumber} (${i + 1})`}
                  className="w-full aspect-[4/3] object-cover rounded-lg"
                />
              ))}
            </div>
          ) : (
            <div className="px-2.5 py-2 text-[12px] text-slate-500 dark:text-slate-400">
              لسه مفيش صور مسجلة للغرفة دي.
            </div>
          )}
        </div>
      )}
      {/* Free-rooms list (v2) — the rooms first, matching the endpoint
          exactly (number, type, floor, capacity, nightly rate). */}
      {rich.freeRooms && rich.freeRooms.length > 0 && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
          <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
            الغرف الفاضية ({rich.freeRooms.length})
          </div>
          <table className="w-full text-[11px] leading-snug">
            <thead>
              <tr className="text-slate-400 dark:text-slate-500 border-t border-slate-100 dark:border-slate-700/60">
                {anyPhotos && <th className="text-start font-bold px-1 py-1">صورة</th>}
                <th className="text-start font-bold px-2 py-1">الغرفة</th>
                <th className="text-start font-bold px-1 py-1">النوع</th>
                <th className="text-start font-bold px-1 py-1">الدور</th>
                <th className="text-start font-bold px-1 py-1">السعة</th>
                <th className="text-end font-bold px-2 py-1">الليلة</th>
              </tr>
            </thead>
            <tbody>
              {rich.freeRooms.map((r) => (
                <tr key={r.roomId} className="border-t border-slate-100 dark:border-slate-700/60">
                  {anyPhotos && (
                    <td className="px-1 py-1">
                      {r.photos && r.photos.length > 0 ? (
                        <AuthedImage
                          url={r.photos[0]}
                          alt={`صورة غرفة ${r.roomNumber}`}
                          className="w-10 h-9 object-cover rounded-md"
                        />
                      ) : (
                        <span className="text-slate-300 dark:text-slate-600">—</span>
                      )}
                    </td>
                  )}
                  <td className="px-2 py-1 font-bold">{r.roomNumber}</td>
                  <td className="px-1 py-1 text-slate-600 dark:text-slate-300">{r.typeName}</td>
                  <td className="px-1 py-1 text-slate-600 dark:text-slate-300">{r.floorName}</td>
                  <td className="px-1 py-1 text-slate-600 dark:text-slate-300">{r.capacity}</td>
                  <td className="px-2 py-1 text-end font-bold whitespace-nowrap">
                    {r.nightlyRate.toLocaleString('en-US')} {rich.currency}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rich.distribution && rich.distribution.length > 0 && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
          <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
            التوزيع على الغرف
          </div>
          {rich.distribution.map((u, i) => (
            <div
              key={`${u.kind}-${u.roomIds.join('-')}-${i}`}
              className="flex items-center gap-1.5 px-2 py-1.5 text-[12px] border-t border-slate-100 dark:border-slate-700/60"
            >
              <div className="flex-1 min-w-0 leading-snug">
                <span className="font-bold">{u.label}</span>
                <span className="text-slate-500 dark:text-slate-400"> — {u.typeName} · {u.guests} من سعة {u.capacity} · {u.total.toLocaleString('en-US')} {rich.currency}</span>
              </div>
              {canCreateBooking && onOpenDraft && u.roomIds.length > 0 && (
                <button
                  onClick={() => {
                    onOpenDraft({ checkIn: rich.checkIn, checkOut: rich.checkOut, roomId: u.roomIds[0] });
                    onClose();
                  }}
                  className="shrink-0 px-2 py-1 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
                >
                  احجز
                </button>
              )}
            </div>
          ))}
          {typeof rich.totalPrice === 'number' && (
            <div className="px-2 py-1.5 bg-amber-50 dark:bg-amber-950/40 border-t border-amber-100 dark:border-amber-900 text-[12px] font-bold text-amber-800 dark:text-amber-200">
              الإجمالي التقديري: {rich.totalPrice.toLocaleString('en-US')} {rich.currency}
              {rich.unplaced !== undefined && rich.unplaced > 0 && (
                <span className="block text-amber-700 dark:text-amber-300 font-normal mt-0.5">
                  تنبيه: {rich.unplaced} {rich.unplaced === 1 ? 'فرد' : 'أفراد'} بلا غرفة في هذا التاريخ
                </span>
              )}
            </div>
          )}
        </div>
      )}
      {rich.cheapestShift && (
        <button
          onClick={() => send(`جروب ${rich.guests ?? ''} فرد ${rich.cheapestShift!.dateLabel} متاح؟`)}
          disabled={sending}
          className="block w-full text-start px-2.5 py-1.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-[12px] leading-snug hover:bg-emerald-100 dark:hover:bg-emerald-950/70 disabled:opacity-50"
        >
          ماذا لو {rich.cheapestShift.dateLabel}؟ يوفّر {rich.cheapestShift.saves.toLocaleString('en-US')} {rich.currency} — اضغط للسؤال عنه
        </button>
      )}
      {rich.alternatives && rich.alternatives.length > 0 && (
        <div>
          <div className="text-[11px] font-bold text-slate-500 dark:text-slate-400 mb-1">تواريخ بديلة — اضغط للسؤال عنها:</div>
          <div className="flex flex-wrap gap-1.5">
            {rich.alternatives.map((a) => (
              <button
                key={a.checkIn}
                onClick={() => send(a.question)}
                disabled={sending}
                className="px-2.5 py-1 rounded-full bg-amber-50 dark:bg-amber-950/40 border border-amber-200/70 dark:border-amber-800/60 text-amber-800 dark:text-amber-200 text-[11px] font-bold hover:bg-amber-100 dark:hover:bg-amber-950/70 disabled:opacity-50"
              >
                {a.dateLabel} · {a.totalPrice.toLocaleString('en-US')} {rich.currency}
              </button>
            ))}
          </div>
        </div>
      )}
      {rich.draftText && (
        <details className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
          <summary className="px-2.5 py-1.5 bg-slate-50 dark:bg-slate-800 text-[12px] font-bold text-slate-700 dark:text-slate-200 cursor-pointer">
            مسودة رسالة للجروب (راجعها قبل الإرسال — لا يُرسل شيء تلقائيًا)
          </summary>
          <div className="px-2.5 py-2 text-[12px] leading-relaxed whitespace-pre-wrap">{rich.draftText}</div>
          <div className="px-2 pb-2">
            <button
              onClick={() => copyDraft(messageId, rich.draftText!)}
              className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700"
            >
              {copiedDraft === messageId ? 'تم النسخ ✓' : 'نسخ الرسالة'}
            </button>
          </div>
        </details>
      )}
    </div>

  );
}

/** Rich morning briefing: arrivals, departures, occupancy, collections, approvals, dirty rooms. */
function BriefingRichView({ rich }: { rich: BriefingRich }) {
  return (
    <div className="mt-2 space-y-2">
      {rich.arrivals && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
          <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
            الوصول ({rich.arrivals.count} — تم {rich.arrivals.done})
          </div>
          {rich.arrivals.items.map((it) => (
            <div key={it.bookingNumber} className="flex items-center gap-1.5 px-2 py-1.5 text-[12px] border-t border-slate-100 dark:border-slate-700/60">
              <span className="font-bold">غرفة {it.roomNumber}</span>
              <span className="text-slate-500 dark:text-slate-400 truncate">{it.guestName}</span>
              <span className="me-auto shrink-0 text-slate-600 dark:text-slate-300">عليه {it.guestDue.toLocaleString('en-US')} {it.currency}</span>
            </div>
          ))}
          {rich.arrivals.count === 0 && (
            <div className="px-2 py-1.5 text-[12px] text-slate-500 dark:text-slate-400 border-t border-slate-100 dark:border-slate-700/60">لا يوجد وصول</div>
          )}
        </div>
      )}
      {rich.departures && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
          <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
            المغادرة ({rich.departures.count} — تم {rich.departures.done})
          </div>
          {rich.departures.items.map((it) => (
            <div key={it.bookingNumber} className="flex items-center gap-1.5 px-2 py-1.5 text-[12px] border-t border-slate-100 dark:border-slate-700/60">
              <span className="font-bold">غرفة {it.roomNumber}</span>
              <span className="text-slate-500 dark:text-slate-400 truncate">{it.guestName}</span>
              <span className="me-auto shrink-0 text-slate-600 dark:text-slate-300">عليه {it.guestDue.toLocaleString('en-US')} {it.currency}</span>
            </div>
          ))}
          {rich.departures.count === 0 && (
            <div className="px-2 py-1.5 text-[12px] text-slate-500 dark:text-slate-400 border-t border-slate-100 dark:border-slate-700/60">لا توجد مغادرة</div>
          )}
        </div>
      )}
      {rich.occupancy && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
          <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
            الإشغال {rich.occupancy.occupancyPct}% — {rich.occupancy.occupiedRooms} مشغولة من أصل {rich.occupancy.totalRooms}، و{rich.occupancy.freeRooms} فاضية
            {rich.occupancy.maintenanceRooms > 0 ? `، و${rich.occupancy.maintenanceRooms} صيانة` : ''}
          </div>
          <div className="px-2 py-2">
            <div className="h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
              <div className="h-full bg-amber-500" style={{ width: `${Math.min(100, rich.occupancy.occupancyPct)}%` }} />
            </div>
            {rich.occupancy.freeByType.length > 0 && (
              <div className="mt-1.5 text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                الفاضي حسب النوع: {rich.occupancy.freeByType.map((t) => `${t.typeName} ${t.count}`).join('، ')}
              </div>
            )}
          </div>
        </div>
      )}
      {rich.collections && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
          <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
            التحصيلات المتوقعة {rich.collections.expectedToday.toLocaleString('en-US')} {rich.baseCurrency} على {rich.collections.dueTodayCount} حجوزات — تم تحصيل {rich.collections.collectedToday.toLocaleString('en-US')}، والمتأخر {rich.collections.overdueTotal.toLocaleString('en-US')} على {rich.collections.overdueCount}
          </div>
          {rich.collections.rows.map((r) => (
            <div key={r.bookingNumber} className="flex items-center gap-1.5 px-2 py-1.5 text-[12px] border-t border-slate-100 dark:border-slate-700/60">
              <span className="font-bold">غرفة {r.roomNumber}</span>
              <span className="text-slate-500 dark:text-slate-400 truncate">{r.guestName}</span>
              <span className="me-auto shrink-0 text-slate-600 dark:text-slate-300">
                {r.totalDue.toLocaleString('en-US')} {r.currency}
                {r.overdue > 0 && <span className="text-red-600 dark:text-red-400"> (متأخر {r.overdue.toLocaleString('en-US')})</span>}
              </span>
            </div>
          ))}
          {rich.collections.rowsTotal === 0 && (
            <div className="px-2 py-1.5 text-[12px] text-slate-500 dark:text-slate-400 border-t border-slate-100 dark:border-slate-700/60">لا توجد تحصيلات مستحقة</div>
          )}
          {rich.collections.rowsTotal > rich.collections.rows.length && (
            <div className="px-2 py-1 text-[11px] text-slate-400 dark:text-slate-500 border-t border-slate-100 dark:border-slate-700/60">
              و{rich.collections.rowsTotal - rich.collections.rows.length} حجوزات أخرى
            </div>
          )}
        </div>
      )}
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          الموافقات المعلقة ({rich.approvals.count}{rich.approvals.ownOnly ? ' باسمك فقط' : ''})
        </div>
        {rich.approvals.items.map((it) => (
          <div key={it.requestNumber} className="flex items-center gap-1.5 px-2 py-1.5 text-[12px] border-t border-slate-100 dark:border-slate-700/60">
            <span className="font-bold">{it.typeLabel}</span>
            <span className="text-slate-500 dark:text-slate-400 truncate">{it.requesterName}{it.bookingNumber ? ` (${it.bookingNumber})` : ''}</span>
            <span className="me-auto shrink-0 text-slate-600 dark:text-slate-300">{it.amount.toLocaleString('en-US')} {it.currency}</span>
          </div>
        ))}
        {rich.approvals.count === 0 && (
          <div className="px-2 py-1.5 text-[12px] text-slate-500 dark:text-slate-400 border-t border-slate-100 dark:border-slate-700/60">لا توجد موافقات معلقة</div>
        )}
      </div>
      {rich.housekeeping && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
          <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
            الغرف المتسخة حاليًا ({rich.housekeeping.dirtyCount})
            {rich.housekeeping.cleaningCount > 0 ? ` — ${rich.housekeeping.cleaningCount} قيد التنظيف` : ''}
          </div>
          {rich.housekeeping.dirtyRooms.length > 0 && (
            <div className="px-2 py-1.5 flex flex-wrap gap-1 border-t border-slate-100 dark:border-slate-700/60">
              {rich.housekeeping.dirtyRooms.map((r) => (
                <span key={r} className="px-2 py-0.5 rounded-full bg-red-50 dark:bg-red-950/40 border border-red-200/70 dark:border-red-800/60 text-red-800 dark:text-red-200 text-[11px] font-bold">غرفة {r}</span>
              ))}
            </div>
          )}
          {rich.housekeeping.dirtyCount === 0 && (
            <div className="px-2 py-1.5 text-[12px] text-slate-500 dark:text-slate-400 border-t border-slate-100 dark:border-slate-700/60">لا توجد غرف متسخة</div>
          )}
        </div>
      )}
    </div>

  );
}

/** Rich collections / debts answer: call-today list (oldest first), pending, pay-later follow-ups. */
function CollectionsRichView({ rich }: { rich: CollectionsRich }) {
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          المستحق اليوم {rich.expectedToday.toLocaleString('en-US')} {rich.baseCurrency} على {rich.dueTodayCount} حجوزات — تم تحصيل {rich.collectedToday.toLocaleString('en-US')}، والمتأخر {rich.overdueTotal.toLocaleString('en-US')} على {rich.overdueCount}
          {rich.ownOnly ? ' (حجوزاتك فقط)' : ''}
        </div>
        {rich.rows.map((r) => (
          <div key={r.bookingNumber} className="flex items-center gap-1.5 px-2 py-1.5 text-[12px] border-t border-slate-100 dark:border-slate-700/60">
            <span className="font-bold">غرفة {r.roomNumber}</span>
            <span className="text-slate-500 dark:text-slate-400 truncate">{r.guestName}</span>
            <span className="me-auto shrink-0 text-slate-600 dark:text-slate-300">
              {r.totalDue.toLocaleString('en-US')} {r.currency}
              {r.overdue > 0 && (
                <span className="text-red-600 dark:text-red-400"> (متأخر {r.overdue.toLocaleString('en-US')} منذ {r.daysLate} {r.daysLate === 1 ? 'يوم' : 'أيام'})</span>
              )}
              {r.pendingAmount > 0 && (
                <span className="text-amber-700 dark:text-amber-300"> + معلّق {r.pendingAmount.toLocaleString('en-US')}</span>
              )}
              {r.remindable === false && (
                <span className="text-slate-400 dark:text-slate-500"> (سبق تذكيرها)</span>
              )}
            </span>
          </div>
        ))}
        {rich.rowsTotal === 0 && (
          <div className="px-2 py-1.5 text-[12px] text-slate-500 dark:text-slate-400 border-t border-slate-100 dark:border-slate-700/60">لا توجد ديون مستحقة اليوم</div>
        )}
        {rich.rowsTotal > rich.rows.length && (
          <div className="px-2 py-1 text-[11px] text-slate-400 dark:text-slate-500 border-t border-slate-100 dark:border-slate-700/60">
            و{rich.rowsTotal - rich.rows.length} حجوزات أخرى
          </div>
        )}
      </div>
      {rich.pendingRows.length > 0 && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-800 overflow-hidden">
          <div className="px-2 py-1.5 bg-amber-50 dark:bg-amber-950/40 text-[11px] font-bold text-amber-800 dark:text-amber-200">
            بانتظار التأكيد {rich.pendingAwaitingConfirmation.toLocaleString('en-US')} {rich.baseCurrency} — مدفوعة على حساب النزيل ولا تُحصَّل مرة أخرى
          </div>
          {rich.pendingRows.map((r) => (
            <div key={r.bookingNumber} className="flex items-center gap-1.5 px-2 py-1.5 text-[12px] border-t border-amber-100 dark:border-amber-900/60">
              <span className="font-bold">غرفة {r.roomNumber}</span>
              <span className="text-slate-500 dark:text-slate-400 truncate">{r.guestName}</span>
              <span className="me-auto shrink-0 text-slate-600 dark:text-slate-300">{r.totalDue.toLocaleString('en-US')} {r.currency}</span>
            </div>
          ))}
        </div>
      )}
      {rich.followUps.length > 0 && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
          <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
            ادفع لاحقًا — متابعة مدير ({rich.followUpCount})
          </div>
          {rich.followUps.map((f) => (
            <div key={f.bookingNumber} className="px-2 py-1.5 text-[12px] border-t border-slate-100 dark:border-slate-700/60 leading-snug">
              <span className="font-bold">غرفة {f.roomNumber}</span>
              <span className="text-slate-500 dark:text-slate-400"> — {f.guestName} — عليه {f.balanceDue.toLocaleString('en-US')} {f.currency}</span>
              {f.payLaterNote && (
                <span className="block text-slate-500 dark:text-slate-400">ملاحظة: {f.payLaterNote}</span>
              )}
            </div>
          ))}
          {rich.followUpCount > rich.followUps.length && (
            <div className="px-2 py-1 text-[11px] text-slate-400 dark:text-slate-500 border-t border-slate-100 dark:border-slate-700/60">
              والإجمالي {rich.followUpCount} متابعات
            </div>
          )}
        </div>
      )}
    </div>

  );
}

/** Rich anomaly / attention alerts: one severity-colored card per alert, with a link to its page. */
function AlertsRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: AlertsRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const sevWord = (s: string) => (s === 'high' ? 'خطير' : s === 'medium' ? 'متوسط' : 'بسيط');
  const sevCard = (s: string) =>
    s === 'high'
      ? 'border-s-4 border-s-red-500'
      : s === 'medium'
        ? 'border-s-4 border-s-amber-500'
        : 'border-s-4 border-s-slate-300 dark:border-s-slate-600';
  const sevChip = (s: string) =>
    s === 'high'
      ? 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-200 border-red-200 dark:border-red-800'
      : s === 'medium'
        ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 border-amber-200 dark:border-amber-800'
        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {rich.total === 0
            ? 'كل حاجة تمام — لا توجد تنبيهات'
            : `التنبيهات (${rich.total}${rich.highCount > 0 ? ` — ${rich.highCount} خطيرة` : ''}${rich.mediumCount > 0 ? `، ${rich.mediumCount} متوسطة` : ''}${rich.ownOnly ? ' — حجوزاتك فقط' : ''})`}
        </div>
        {rich.items.map((it) => (
          <div key={`${it.rule}-${it.ref}`} className={`px-2 py-1.5 text-[12px] border-t border-slate-100 dark:border-slate-700/60 leading-snug bg-white dark:bg-slate-800 ${sevCard(it.severity)}`}>
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className={`px-1.5 py-0.5 rounded-full border text-[10px] font-bold ${sevChip(it.severity)}`}>{sevWord(it.severity)}</span>
              <span className="font-bold">{it.title}</span>
            </div>
            <div className="mt-0.5 text-slate-600 dark:text-slate-300">{it.text}</div>
            {onNavigate && (
              <button
                onClick={() => {
                  onNavigate(it.linkRoute as RouteKey);
                  onClose();
                }}
                className="mt-1 px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
              >
                فتح {it.linkLabel}
              </button>
            )}
          </div>
        ))}
        {rich.total === 0 && (
          <div className="px-2 py-1.5 text-[12px] text-slate-500 dark:text-slate-400 border-t border-slate-100 dark:border-slate-700/60">لا توجد تنبيهات تستدعي الانتباه اليوم.</div>
        )}
        {rich.total > rich.items.length && (
          <div className="px-2 py-1 text-[11px] text-slate-400 dark:text-slate-500 border-t border-slate-100 dark:border-slate-700/60">
            و{rich.total - rich.items.length} تنبيهات أخرى
          </div>
        )}
      </div>
    </div>
  );
}

/** Rich guest-CRM answer: guest card with visits, money, VIP/blacklist, preferences. */
function GuestCrmRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: GuestCrmRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const money = (n: number) => `${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${rich.baseCurrency}`;
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center gap-1.5 flex-wrap">
          <span>{rich.guestNameAr || rich.guestName} ({rich.guestCode})</span>
          {rich.vipLevel !== 'STANDARD' && (
            <span className="px-1.5 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800 text-[10px]">
              {rich.vipLabel === 'VIP' ? 'VIP' : `ذهبي${rich.vipReason ? ` — ${rich.vipReason}` : ''}`}
            </span>
          )}
          {rich.ownOnly && <span className="text-slate-400 dark:text-slate-500">— حجوزاتك فقط</span>}
        </div>
        {rich.isBlacklisted && (
          <div className="px-2 py-1.5 text-[12px] font-bold bg-red-50 dark:bg-red-950/50 text-red-800 dark:text-red-200 border-t border-red-200 dark:border-red-800">
            ⚠ في القائمة السوداء — السبب: {rich.blacklistReason || 'بدون سبب مسجل — راجع المدير'}
          </div>
        )}
        <div className="grid grid-cols-3 divide-x divide-x-reverse divide-slate-100 dark:divide-slate-700/60 text-center border-t border-slate-100 dark:border-slate-700/60">
          <div className="px-1 py-1.5">
            <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">الزيارات</div>
            <div className="font-extrabold text-sm">{rich.visits}</div>
          </div>
          <div className="px-1 py-1.5">
            <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">آخر زيارة</div>
            <div className="font-extrabold text-[11px] pt-0.5">{rich.lastVisit ? rich.lastVisit : '—'}</div>
          </div>
          <div className="px-1 py-1.5">
            <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">المدفوع المعتمد</div>
            <div className="font-extrabold text-[11px] pt-0.5">{money(rich.totalPaidBase)}</div>
          </div>
        </div>
        <div className="px-2 py-1.5 text-[12px] border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug space-y-0.5">
          <div>
            المتبقي عليه: <span className={rich.openBalanceBase > 0.005 ? 'font-bold text-red-600 dark:text-red-400' : 'font-bold'}>{money(rich.openBalanceBase)}</span>
            {rich.pendingAmountBase > 0.005 && <span className="text-slate-500 dark:text-slate-400"> (منها معلّق بانتظار التأكيد {money(rich.pendingAmountBase)} — لا يُحصَّل مرة أخرى)</span>}
          </div>
          {rich.creditBalanceBase > 0.005 && <div>رصيد دائن له: <span className="font-bold">{money(rich.creditBalanceBase)}</span></div>}
          {rich.currentStay && <div>مقيم الآن: غرفة {rich.currentStay.roomNumber} حتى {rich.currentStay.checkOut}.</div>}
          {rich.preferences.length > 0 && <div>التفضيلات: {rich.preferences.join('، ')}.</div>}
          {rich.openComplaintsCount > 0 && (
            <div className="font-bold text-amber-700 dark:text-amber-300">
              شكاوى مفتوحة ({rich.openComplaintsCount}){rich.openComplaints.length > 0 ? `: ${rich.openComplaints.map((c) => c.title).join('، ')}` : ''}
            </div>
          )}
          {rich.stays.length > 0 && (
            <div className="text-slate-500 dark:text-slate-400">
              آخر الإقامات: {rich.stays.map((s) => `${s.bookingNumber} — غرفة ${s.roomNumber} (${s.checkIn} → ${s.checkOut})`).join('، ')}
            </div>
          )}
          {rich.unconvertedCurrencies.length > 0 && (
            <div className="text-amber-700 dark:text-amber-300">تنبيه: مبالغ بعملة {rich.unconvertedCurrencies.join('، ')} لم تدخل الإجمالي لعدم وجود سعر صرف محفوظ.</div>
          )}
        </div>
        {onNavigate && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800">
            <button
              onClick={() => {
                onNavigate('guests');
                onClose();
              }}
              className="px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
            >
              فتح ملف الضيف
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function HousekeepingTaskChip({ task }: { task: HousekeepingTaskItem }) {
  const tone =
    task.status === 'READY'
      ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200 border-emerald-200 dark:border-emerald-800'
      : task.status === 'NEEDS_RECLEAN'
        ? 'bg-red-50 dark:bg-red-950/50 text-red-800 dark:text-red-200 border-red-200 dark:border-red-800'
        : task.status === 'IN_PROGRESS'
          ? 'bg-sky-50 dark:bg-sky-950/50 text-sky-800 dark:text-sky-200 border-sky-200 dark:border-sky-800'
          : 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 border-amber-200 dark:border-amber-800';
  return (
    <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-lg border text-[11px] font-bold ${tone}`}>
      غرفة {task.roomNumber} · {task.taskTypeAr} · {task.statusAr}
      {task.priority === 'HIGH' && <span>• أولوية عالية</span>}
    </span>
  );
}

/** One housekeeping answer: per-worker distribution, room status, absence + coverage, late rooms, points ranking. */
function HousekeepingRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: HousekeepingRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const sectionTitle =
    rich.section === 'assignment'
      ? 'توزيع مهام النهاردة'
      : rich.section === 'room_status'
        ? 'حالة الغرفة'
        : rich.section === 'absence'
          ? 'الغياب والتغطية'
          : rich.section === 'late_rooms'
            ? 'الغرف المتأخرة'
            : 'ترتيب النقاط';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center gap-1.5 flex-wrap">
          <span>{sectionTitle} — {rich.dateLabel}</span>
          {rich.ownOnly && <span className="text-slate-400 dark:text-slate-500">— مهامك فقط</span>}
        </div>
        <div className="grid grid-cols-5 divide-x divide-x-reverse divide-slate-100 dark:divide-slate-700/60 text-center border-t border-slate-100 dark:border-slate-700/60">
          <div className="px-1 py-1.5">
            <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">مهام اليوم</div>
            <div className="font-extrabold text-sm">{rich.summary.totalTasks}</div>
          </div>
          <div className="px-1 py-1.5">
            <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">مفتوحة</div>
            <div className="font-extrabold text-sm">{rich.summary.openTasks}</div>
          </div>
          <div className="px-1 py-1.5">
            <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">جاهزة</div>
            <div className="font-extrabold text-sm">{rich.summary.doneTasks}</div>
          </div>
          <div className="px-1 py-1.5">
            <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">متسخة</div>
            <div className="font-extrabold text-sm">{rich.summary.dirtyCount}</div>
          </div>
          <div className="px-1 py-1.5">
            <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">جاهزة للسكن</div>
            <div className="font-extrabold text-sm">{rich.summary.readyCount}</div>
          </div>
        </div>

        {rich.section === 'assignment' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug space-y-1.5">
            {(rich.workers || []).map((w) => (
              <div key={w.userId ?? 'unassigned'} className="text-[12px]">
                <span className="font-bold">{w.name}</span>
                <span className="text-slate-500 dark:text-slate-400"> — {w.tasks.length} {w.tasks.length === 1 ? 'مهمة' : 'مهام'} ({w.openCount} مفتوحة، {w.doneCount} جاهزة):</span>
                <span className="flex flex-wrap gap-1 mt-1">
                  {w.tasks.map((t) => (
                    <HousekeepingTaskChip key={t.taskId} task={t} />
                  ))}
                </span>
              </div>
            ))}
            {(rich.unassigned || []).length > 0 && (
              <div className="text-[12px]">
                <span className="font-bold text-amber-700 dark:text-amber-300">بلا عامل معيّن:</span>
                <span className="flex flex-wrap gap-1 mt-1">
                  {(rich.unassigned || []).map((t) => (
                    <HousekeepingTaskChip key={t.taskId} task={t} />
                  ))}
                </span>
              </div>
            )}
            {(rich.workers || []).length === 0 && (rich.unassigned || []).length === 0 && (
              <div className="text-[12px] text-slate-500 dark:text-slate-400">لا توجد مهام مسجلة لليوم.</div>
            )}
          </div>
        )}

        {rich.section === 'room_status' && rich.roomStatus && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1">
            <div>
              غرفة {rich.roomStatus.roomNumber}: <span className="font-bold">{rich.roomStatus.hkStatusAr || 'غير موجودة'}</span>
            </div>
            {rich.roomStatus.task ? (
              <div className="flex flex-wrap gap-1">
                <HousekeepingTaskChip task={rich.roomStatus.task} />
                {rich.roomStatus.task.assignedName && <span className="text-slate-500 dark:text-slate-400 pt-0.5">معيّنة لـ{rich.roomStatus.task.assignedName}</span>}
              </div>
            ) : (
              <div className="text-slate-500 dark:text-slate-400">لا توجد مهمة نظافة مسجلة لها اليوم.</div>
            )}
          </div>
        )}

        {rich.section === 'absence' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            {(rich.absent || []).length === 0 ? (
              <div>
                لا يوجد غائبون في فريق النظافة — الحاضرون {rich.presentCount ?? 0}.
                {(rich.onLeaveNames || []).length > 0 && <span className="text-slate-500 dark:text-slate-400"> في إجازة: {(rich.onLeaveNames || []).join('، ')}.</span>}
              </div>
            ) : (
              (rich.absent || []).map((a) => (
                <div key={a.employeeId} className="space-y-0.5">
                  <div>
                    <span className="font-bold">{a.name}</span>
                    <span className="text-red-600 dark:text-red-400 font-bold"> — غائب</span>
                    {a.openTaskRooms.length > 0 && (
                      <span className="text-slate-500 dark:text-slate-400"> — عليها {a.openTaskRooms.length} {a.openTaskRooms.length === 1 ? 'غرفة مفتوحة' : 'غرف مفتوحة'} (غرفة {a.openTaskRooms.join('، غرفة ')})</span>
                    )}
                  </div>
                  {a.covered.map((c) => (
                    <div key={`c-${c.roomNumber}`} className="text-emerald-700 dark:text-emerald-300">
                      ✓ غرفة {c.roomNumber} مغطاة بالفعل — {c.coveredBy}
                    </div>
                  ))}
                  {a.suggested.map((s) => (
                    <div key={`s-${s.roomNumber}`} className="text-amber-700 dark:text-amber-300">
                      اقتراح التغطية: غرفة {s.roomNumber} ← {s.suggestedBy} ({s.reason})
                    </div>
                  ))}
                  {a.uncovered.length > 0 && (
                    <div className="text-red-600 dark:text-red-400 font-bold">بلا تغطية: غرفة {a.uncovered.join('، غرفة ')}</div>
                  )}
                </div>
              ))
            )}
            {(rich.onLeaveNames || []).length > 0 && (rich.absent || []).length > 0 && (
              <div className="text-slate-500 dark:text-slate-400">في إجازة: {(rich.onLeaveNames || []).join('، ')}.</div>
            )}
            <div className="text-slate-500 dark:text-slate-400 text-[11px]">التغطية المقترحة اقتراح فقط — تُنفَّذ من صفحة النظافة وتجهيز الغرف.</div>
          </div>
        )}

        {rich.section === 'late_rooms' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1">
            {(rich.lateRooms || []).length === 0 ? (
              <div className="text-slate-500 dark:text-slate-400">لا توجد غرف متأخرة — كل الغرف المتسخة منذ أقل من 3 أيام.</div>
            ) : (
              (rich.lateRooms || []).map((r) => (
                <div key={r.roomNumber}>
                  <span className="font-bold">غرفة {r.roomNumber}</span>
                  <span className="text-red-600 dark:text-red-400 font-bold"> — متسخة منذ {r.ageDays} {r.ageDays === 1 ? 'يوم' : r.ageDays === 2 ? 'يومين' : 'أيام'}</span>
                  {r.taskStatusAr && <span className="text-slate-500 dark:text-slate-400"> ({r.taskStatusAr})</span>}
                  {r.assignedName && <span className="text-slate-500 dark:text-slate-400"> — معيّنة لـ{r.assignedName}</span>}
                </div>
              ))
            )}
          </div>
        )}

        {rich.section === 'points' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1">
            {(rich.leaderboard || []).length === 0 ? (
              <div className="text-slate-500 dark:text-slate-400">لا توجد نقاط مسجلة اليوم بعد.</div>
            ) : (
              (rich.leaderboard || []).map((r) => (
                <div key={r.userId ?? r.name} className="flex items-center gap-2">
                  <span className="font-extrabold w-5 text-center">{r.rank}.</span>
                  <span className="font-bold flex-1">{r.name}</span>
                  <span>{r.points} نقطة</span>
                  <span className="text-slate-500 dark:text-slate-400">({r.roomsCompleted} غرفة)</span>
                </div>
              ))
            )}
            {rich.ownOnly && rich.myRank !== null && rich.myRank !== undefined && (
              <div className="text-slate-500 dark:text-slate-400">ترتيبك اليوم: {rich.myRank}.</div>
            )}
          </div>
        )}

        {onNavigate && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800">
            <button
              onClick={() => {
                onNavigate('housekeeping');
                onClose();
              }}
              className="px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
            >
              فتح صفحة النظافة وتجهيز الغرف
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** One shifts & staff answer: current/next shift, shortage, handover, absence + cover. */
function ShiftsRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: ShiftsRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const sectionTitle =
    rich.section === 'now'
      ? 'الوردية الحالية'
      : rich.section === 'next'
        ? 'الوردية اللي جاية'
        : rich.section === 'shortage'
          ? 'النقص في الورديات'
          : rich.section === 'handover'
            ? 'تسليم الوردية والعهدة'
            : 'الغياب والتغطية';
  const stateColor = (state: string) =>
    state === 'PRESENT'
      ? 'text-emerald-700 dark:text-emerald-300'
      : state === 'LATE'
        ? 'text-amber-700 dark:text-amber-300'
        : state === 'ABSENT'
          ? 'text-red-600 dark:text-red-400 font-bold'
          : 'text-slate-500 dark:text-slate-400';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center gap-1.5 flex-wrap">
          <span>{sectionTitle} — {rich.dateLabel}</span>
          {rich.ownOnly && <span className="text-slate-400 dark:text-slate-500">— ورديتك فقط{rich.scopeShiftAr ? ` (${rich.scopeShiftAr})` : ''}</span>}
        </div>

        {rich.section !== 'handover' && (
          <div className="grid grid-cols-5 divide-x divide-x-reverse divide-slate-100 dark:divide-slate-700/60 text-center border-t border-slate-100 dark:border-slate-700/60">
            <div className="px-1 py-1.5">
              <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">المتوقع</div>
              <div className="font-extrabold text-sm">{rich.summary.expected}</div>
            </div>
            <div className="px-1 py-1.5">
              <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">حاضر</div>
              <div className="font-extrabold text-sm">{rich.summary.present}</div>
            </div>
            <div className="px-1 py-1.5">
              <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">متأخر</div>
              <div className="font-extrabold text-sm">{rich.summary.late}</div>
            </div>
            <div className="px-1 py-1.5">
              <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">غائب</div>
              <div className="font-extrabold text-sm">{rich.summary.absent}</div>
            </div>
            <div className="px-1 py-1.5">
              <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">في إجازة</div>
              <div className="font-extrabold text-sm">{rich.summary.onLeave}</div>
            </div>
          </div>
        )}

        {rich.section === 'shortage' && (
          <div className={`px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[12px] font-bold ${rich.summary.hasShortage ? 'bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300' : 'bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-300'}`}>
            {rich.summary.hasShortage ? 'فيه نقص في الورديات — راجع التفاصيل أدناه.' : 'مفيش نقص في الورديات — كل وردية فيها موظفيها.'}
          </div>
        )}

        {(rich.section === 'now' || rich.section === 'next') && rich.currentShift && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1">
            <div>
              وردية {rich.currentShift.shiftAr} ({rich.currentShift.shiftNumber}): <span className="font-bold">{rich.currentShift.statusAr}</span>
              {' '}— فتحها {rich.currentShift.openedBy} الساعة {rich.currentShift.openedAt.slice(11, 16)}
              {rich.currentShift.closedBy && <span> — أغلقها {rich.currentShift.closedBy} الساعة {(rich.currentShift.closedAt || '').slice(11, 16)}</span>}
              {rich.currentShift.receivedBy && <span> — استلمها {rich.currentShift.receivedBy}</span>}
            </div>
          </div>
        )}

        {(rich.section === 'now' || rich.section === 'next') && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1">
            {rich.section === 'next' && (
              <div>
                الوردية اللي جاية: <span className="font-bold">{rich.summary.nextShiftAr}</span>
                {' '}— المتوقع {rich.summary.nextExpected}، واللي جايين {rich.summary.nextComing}
              </div>
            )}
            {(rich.staff || []).length === 0 ? (
              <div className="text-slate-500 dark:text-slate-400">لا يوجد موظفون معيّنون على هذه الوردية.</div>
            ) : (
              (rich.staff || []).map((st) => (
                <div key={st.employeeId} className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold">{st.name}</span>
                  <span className="text-slate-500 dark:text-slate-400">({st.jobTitle || st.department} — وردية {st.shiftAr})</span>
                  <span className={stateColor(st.state)}>{st.stateAr}{st.state === 'LATE' && st.minutesLate !== null && st.minutesLate > 0 ? ` ${st.minutesLate} دقيقة` : ''}</span>
                  {st.checkInAt && <span className="text-slate-500 dark:text-slate-400">— دخل {st.checkInAt.slice(11, 16)}</span>}
                </div>
              ))
            )}
          </div>
        )}

        {rich.section === 'shortage' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1">
            {(rich.groups || []).map((g) => (
              <div key={g.key} className="flex items-center gap-1.5 flex-wrap">
                <span className="font-bold">وردية {g.labelAr}:</span>
                <span>المتوقع {g.expected}، حاضر {g.present}، {rich.currentShift && rich.currentShift.shiftKey === g.key ? `غائب ${g.absent}` : `لم يصل بعد ${g.absent}`}، في إجازة {g.onLeave}</span>
                {rich.currentShift && rich.currentShift.shiftKey === g.key && g.missing > 0 && <span className="text-red-600 dark:text-red-400 font-bold">— ناقص {g.missing}</span>}
                {g.expected === 0 && <span className="text-red-600 dark:text-red-400 font-bold">— بلا موظفين معيّنين</span>}
              </div>
            ))}
            <div className="text-slate-500 dark:text-slate-400 text-[11px]">الوردية اللي جاية: {rich.summary.nextShiftAr} — جايين {rich.summary.nextComing} من {rich.summary.nextExpected}.</div>
          </div>
        )}

        {rich.section === 'handover' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            {rich.lastShift ? (
              <div>
                <span className="font-bold">آخر تسليم وردية:</span> وردية {rich.lastShift.shiftAr} ({rich.lastShift.shiftNumber}) — فتحها {rich.lastShift.openedBy}، أغلقها {rich.lastShift.closedBy || '—'} الساعة {(rich.lastShift.closedAt || '').slice(11, 16)}، {rich.lastShift.receivedBy ? `واستلمها ${rich.lastShift.receivedBy}` : 'ولم تُستلم بعد'}
                {rich.lastShift.variance !== null && rich.lastShift.variance !== 0 && <span> — فرق العدّ: {rich.lastShift.variance > 0 ? '+' : ''}{rich.lastShift.variance}</span>}
              </div>
            ) : (
              <div className="text-slate-500 dark:text-slate-400">لا يوجد تسليم وردية مسجل.</div>
            )}
            {(rich.handovers || []).length === 0 ? (
              <div className="text-slate-500 dark:text-slate-400">لا يوجد تسليم عهدة مسجل النهاردة.</div>
            ) : (
              (rich.handovers || []).map((h, i) => (
                <div key={i}>
                  <span className="font-bold">{h.fromName}</span> سلّم لـ<span className="font-bold">{h.toName}</span>
                  {' '}— {h.containerName} ({h.amount} {h.currency}) — <span className={h.status === 'COMPLETED' ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}>{h.statusAr}</span>
                  {h.acceptedBy && <span className="text-slate-500 dark:text-slate-400"> — قبلها {h.acceptedBy}</span>}
                </div>
              ))
            )}
            <div className="text-slate-500 dark:text-slate-400 text-[11px]">التسليم والاستلام يتم من صفحة الورديات فقط.</div>
          </div>
        )}

        {rich.section === 'absence' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            {(rich.absent || []).length === 0 ? (
              <div>
                لا يوجد غائبون النهاردة — الحاضرون {rich.presentCount ?? 0} من {rich.totalStaff ?? 0}.
                {(rich.onLeaveNames || []).length > 0 && <span className="text-slate-500 dark:text-slate-400"> في إجازة: {(rich.onLeaveNames || []).join('، ')}.</span>}
              </div>
            ) : (
              (rich.absent || []).map((a) => (
                <div key={a.employeeId} className="space-y-0.5">
                  <div>
                    <span className="font-bold">{a.name}</span>
                    <span className="text-red-600 dark:text-red-400 font-bold"> — غائب</span>
                    <span className="text-slate-500 dark:text-slate-400"> ({a.jobTitle || a.department} — وردية {a.shiftAr})</span>
                  </div>
                  {a.suggestedCover.length > 0 ? (
                    <div className="text-amber-700 dark:text-amber-300">اقتراح التغطية: {a.suggestedCover.join(' أو ')}</div>
                  ) : (
                    <div className="text-red-600 dark:text-red-400 font-bold">ولا يوجد مقترح تغطية</div>
                  )}
                </div>
              ))
            )}
            {(rich.onLeaveNames || []).length > 0 && (rich.absent || []).length > 0 && (
              <div className="text-slate-500 dark:text-slate-400">في إجازة: {(rich.onLeaveNames || []).join('، ')}.</div>
            )}
            <div className="text-slate-500 dark:text-slate-400 text-[11px]">التغطية المقترحة اقتراح فقط — تُنفَّذ من صفحة الورديات.</div>
          </div>
        )}

        {onNavigate && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800">
            <button
              onClick={() => {
                onNavigate('shifts');
                onClose();
              }}
              className="px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
            >
              فتح صفحة الورديات
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Rich channels answer: monthly receivable, commission, Airbnb settlement, collection status (wave-1 item 7). */
function ChannelsRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: ChannelsRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const sectionTitle =
    rich.section === 'monthly'
      ? `تسوية ${rich.channelNameAr || 'بوكينج دوت كوم'} — شهر ${rich.periodLabel}`
      : rich.section === 'commission'
        ? `عمولة القنوات — شهر ${rich.periodLabel}`
        : rich.section === 'airbnb'
          ? 'تسوية إير بي إن بي — لكل حجز على حدة'
          : rich.booking
            ? `تحصيل حجز ${rich.booking.bookingNumber}`
            : `تحصيل ${rich.channelNameAr || 'القنوات'}`;
  const fmt = (n: number) => `${n.toLocaleString('en-US')} ${rich.baseCurrency}`;
  const statusColor = (status: string) =>
    status === 'RECEIVED'
      ? 'text-emerald-700 dark:text-emerald-300 font-bold'
      : status === 'PARTIAL'
        ? 'text-amber-700 dark:text-amber-300 font-bold'
        : status === 'VARIANCE'
          ? 'text-red-600 dark:text-red-400 font-bold'
          : 'text-slate-500 dark:text-slate-400';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center gap-1.5 flex-wrap">
          <span>{sectionTitle}</span>
          {rich.ownOnly && <span className="text-slate-400 dark:text-slate-500">— حجوزاتك فقط</span>}
        </div>

        {/* Collection verdict banner — a single booking's status sits
            ABOVE the detail, so it can never be buried under it. */}
        {rich.section === 'collection' && rich.booking && (
          <div className={`px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[12px] font-bold ${rich.booking.collected ? 'bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-300' : 'bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-300'}`}>
            {rich.booking.collected ? 'متحصلة بالكامل ✓ — وصل الصافي كاملًا من القناة.' : `لسه ما اتحصلش — المتبقي ${fmt(rich.booking.outstanding)} من القناة.`}
          </div>
        )}

        <div className="grid grid-cols-5 divide-x divide-x-reverse divide-slate-100 dark:divide-slate-700/60 text-center border-t border-slate-100 dark:border-slate-700/60">
          <div className="px-1 py-1.5">
            <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">الإجمالي</div>
            <div className="font-extrabold text-sm">{fmt(rich.summary.gross)}</div>
          </div>
          <div className="px-1 py-1.5">
            <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">العمولة</div>
            <div className="font-extrabold text-sm">{fmt(rich.summary.commission)}</div>
          </div>
          <div className="px-1 py-1.5">
            <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">الصافي</div>
            <div className="font-extrabold text-sm">{fmt(rich.summary.net)}</div>
          </div>
          <div className="px-1 py-1.5">
            <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">وصل فعلًا</div>
            <div className="font-extrabold text-sm">{fmt(rich.summary.received)}</div>
          </div>
          <div className="px-1 py-1.5">
            <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">المتبقي</div>
            <div className="font-extrabold text-sm">{fmt(rich.summary.remaining)}</div>
          </div>
        </div>

        {rich.section === 'commission' && (rich.channels || []).length > 0 && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            {rich.channels.map((c) => (
              <div key={c.code} className="flex items-center gap-1.5 flex-wrap">
                <span className="font-bold">{c.nameAr}</span>
                <span>— النسبة {c.rate}% — عمولة الشهر {fmt(c.monthCommission)} على إجمالي {fmt(c.monthGross)} (صافي {fmt(c.monthNet)}) — والعمولة كل الفترات {fmt(c.allTimeCommission)}</span>
              </div>
            ))}
            <div className="text-slate-500 dark:text-slate-400 text-[11px]">العمولة مصروف (حساب 5205) — بتتسجل على القناة، مش بتتخصم خفيةً من المستحق.</div>
          </div>
        )}

        {rich.section !== 'commission' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            {(rich.stays || []).length === 0 ? (
              <div className="text-slate-500 dark:text-slate-400">لا توجد حجوزات قنوات في هذه الفترة.</div>
            ) : (
              (rich.stays || []).map((s) => (
                <div key={s.stayId} className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold">غرفة {s.roomNumber}</span>
                  <span className="text-slate-500 dark:text-slate-400">({s.bookingNumber})</span>
                  <span>{s.guestName ? `— ${s.guestName} — ` : '— '}غادر {s.checkOut}</span>
                  <span>— صافي {fmt(s.net)}، وصل {fmt(s.received)}</span>
                  <span className={statusColor(s.status)}>{s.statusAr}</span>
                  {!s.hasSettlement && <span className="text-slate-400 dark:text-slate-500">— بلا تسوية مسجلة</span>}
                </div>
              ))
            )}
            {rich.staysTotal > (rich.stays || []).length && (
              <div className="text-slate-500 dark:text-slate-400 text-[11px]">و{rich.staysTotal - (rich.stays || []).length} حجوزات أخرى — التفاصيل الكاملة في صفحة القنوات.</div>
            )}
            {rich.settlement && (
              <div className={rich.settlement.storedStale ? 'text-amber-700 dark:text-amber-300 font-bold' : ''}>
                التسوية المسجلة: {rich.settlement.statusAr} — صافٍ {fmt(rich.settlement.netExpected)}، وواصل {fmt(rich.settlement.receivedTotal)}
                {rich.settlement.storedStale ? ' — ⚠ قديمة: أرقامها مختلفة عن الأرقام الحالية أعلاه، أعد توليدها من صفحة القنوات.' : ' — مطابقة للأرقام أعلاه.'}
              </div>
            )}
            {rich.booking && rich.booking.payouts.length > 0 && (
              <div className="text-slate-500 dark:text-slate-400 text-[11px]">
                الدفعات المسجلة: {rich.booking.payouts.map((p) => `${fmt(p.amount)} — مرجع ${p.reference} (${p.receivedDate})`).join('، ')}.
              </div>
            )}
            <div className="text-slate-500 dark:text-slate-400 text-[11px]">ده مستحق من القناة مش من الضيف، ولا يُقال عنه «محصَّل» حتى يوصل فعلًا. توليد التسويات وتسجيل الدفعات يتم من صفحة القنوات فقط.</div>
          </div>
        )}

        {onNavigate && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800">
            <button
              onClick={() => {
                onNavigate('channels');
                onClose();
              }}
              className="px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
            >
              فتح صفحة القنوات
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Rich buffet & stock answer: sales, low stock, top sellers, open invoices, recipe cost, staff accounts. */
function BuffetRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: BuffetRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const sectionTitle =
    rich.section === 'low_stock'
      ? 'نواقص مخزن البوفيه'
      : rich.section === 'sales'
        ? 'مبيعات البوفيه النهاردة'
        : rich.section === 'top_sellers'
          ? `أكتر حاجة بتتباع في البوفيه${rich.todayOnly ? ' — النهاردة' : ''}`
          : rich.section === 'open_invoices'
            ? 'الفواتير المفتوحة في البوفيه'
            : rich.section === 'recipe'
              ? rich.recipe
                ? `تكلفة ${rich.recipe.nameAr}`
                : 'تكلفة الوصفات'
              : 'حسابات موظفي البوفيه';
  const fmt = (n: number) => `${n.toLocaleString('en-US')} ${rich.baseCurrency}`;
  const fmtMoney2 = (n: number) => `${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${rich.baseCurrency}`;
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {sectionTitle}
        </div>

        {(rich.section === 'sales' || rich.section === 'open_invoices') && (
          <div className="grid grid-cols-4 divide-x divide-x-reverse divide-slate-100 dark:divide-slate-700/60 text-center border-t border-slate-100 dark:border-slate-700/60">
            <div className="px-1 py-1.5">
              <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">{rich.section === 'sales' ? 'مبيعات اليوم' : 'المستحق الكلي'}</div>
              <div className="font-extrabold text-sm">{rich.section === 'sales' ? fmtMoney2(rich.summary.sales) : fmtMoney2(rich.summary.dueTotal)}</div>
            </div>
            <div className="px-1 py-1.5">
              <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">{rich.section === 'sales' ? 'الطلبات' : 'من الضيوف'}</div>
              <div className="font-extrabold text-sm">{rich.section === 'sales' ? rich.summary.ordersCount : fmtMoney2(rich.summary.dueGuests)}</div>
            </div>
            <div className="px-1 py-1.5">
              <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">{rich.section === 'sales' ? (rich.canSeeProfit ? 'الربح' : 'الخصومات') : 'من الموظفين'}</div>
              <div className="font-extrabold text-sm">{rich.section === 'sales' ? (rich.canSeeProfit ? fmtMoney2(rich.summary.profit) : fmtMoney2(rich.summary.discounts)) : fmtMoney2(rich.summary.dueStaff)}</div>
            </div>
            <div className="px-1 py-1.5">
              <div className="text-[10px] text-slate-500 dark:text-slate-400 font-bold">{rich.section === 'sales' ? 'المستحق' : 'آجلين'}</div>
              <div className="font-extrabold text-sm">{rich.section === 'sales' ? fmtMoney2(rich.summary.dueTotal) : fmtMoney2(rich.summary.dueCredit)}</div>
            </div>
          </div>
        )}

        <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
          {rich.section === 'low_stock' && (
            <>
              {(rich.lowStock || []).length === 0 && (rich.zeroServing || []).length === 0 ? (
                <div className="text-slate-500 dark:text-slate-400">لا توجد نواقص حاليًا — كل الأصناف فوق حد إعادة الطلب.</div>
              ) : (
                <>
                  {(rich.lowStock || []).map((i) => (
                    <div key={i.itemId} className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-bold">{i.nameAr}</span>
                      {i.warehouseNameAr && <span className="text-slate-500 dark:text-slate-400">({i.warehouseNameAr})</span>}
                      <span>— المتبقي {i.totalQty.toLocaleString('en-US')} {i.uom} — نشتري {i.toBuy.toLocaleString('en-US')} {i.uom}{i.packsToBuy > 0 ? ` (${i.packsToBuy} ${i.packUnit || 'عبوة'})` : ''}{rich.canSeeProfit ? ` — تكلفة تقديرية ${fmt(i.estCost)}` : ''}</span>
                      {i.forecastQty > 0 && <span className="text-amber-700 dark:text-amber-300 font-bold">— منها {i.forecastQty.toLocaleString('en-US')} {i.uom} لتغطية بكرة</span>}
                    </div>
                  ))}
                  {(rich.zeroServing || []).length > 0 && (
                    <div className="text-red-600 dark:text-red-400 font-bold">
                      نفدت من القائمة: {(rich.zeroServing || []).map((z) => `${z.nameAr} (${fmt(z.salePrice)})`).join('، ')}.
                    </div>
                  )}
                  {rich.forecast && rich.forecast.covers > 0 && (
                    <div className="text-slate-500 dark:text-slate-400 text-[11px]">
                      توقع بكرة ({rich.forecast.date}): {rich.forecast.covers} فرد في {rich.forecast.rooms} غرفة{rich.forecast.boxName ? ` — وأكتر وجبة بتتباع «${rich.forecast.boxName}»` : ''}.
                    </div>
                  )}
                </>
              )}
            </>
          )}

          {rich.section === 'sales' && (
            <>
              {rich.canSeeProfit && (
                <div className="text-slate-500 dark:text-slate-400">
                  التكلفة {fmtMoney2(rich.summary.cost)} — الربح {fmtMoney2(rich.summary.profit)}{rich.summary.discounts > 0 ? ` — الخصومات ${fmtMoney2(rich.summary.discounts)}` : ''}.
                </div>
              )}
              {(rich.topSellers || []).length > 0 && (
                <div>
                  <span className="font-bold">أكتر حاجة اتباعت النهاردة: </span>
                  {(rich.topSellers || []).slice(0, 3).map((t) => `${t.nameAr} (${t.qtySold.toLocaleString('en-US')} مرة — ${fmtMoney2(t.revenue)})`).join('، ')}.
                </div>
              )}
              <div className="text-slate-500 dark:text-slate-400 text-[11px]">بوفيه فقط — لا يختلط بفوليو الغرف.</div>
            </>
          )}

          {rich.section === 'top_sellers' && (
            <>
              {(rich.topSellers || []).length === 0 ? (
                <div className="text-slate-500 dark:text-slate-400">مفيش مبيعات مسجلة — مفيش حاجة اتباعت.</div>
              ) : (
                (rich.topSellers || []).slice(0, 5).map((t) => (
                  <div key={t.id} className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold">{t.nameAr}</span>
                    <span>— {t.qtySold.toLocaleString('en-US')} مرة — إيراد {fmtMoney2(t.revenue)}</span>
                    {rich.canSeeProfit && <span>— ربح {fmtMoney2(t.profit)} (هامش {t.margin}%)</span>}
                  </div>
                ))
              )}
              {rich.topSellers.length > 5 && (
                <div className="text-slate-500 dark:text-slate-400 text-[11px]">و{rich.topSellers.length - 5} أصناف أخرى — التفاصيل الكاملة في صفحة البوفيه.</div>
              )}
            </>
          )}

          {rich.section === 'open_invoices' && (
            <>
              {(rich.invoices || []).length === 0 ? (
                <div className="text-slate-500 dark:text-slate-400">مفيش فواتير مفتوحة على الغرف حاليًا.</div>
              ) : (
                (rich.invoices || []).slice(0, 5).map((inv) => (
                  <div key={inv.orderId} className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold">{inv.roomNumber ? `غرفة ${inv.roomNumber}` : inv.bookingNumber}</span>
                    <span className="text-slate-500 dark:text-slate-400">({inv.orderNumber} — {inv.createdAt})</span>
                    <span>— {inv.guestName || 'نزيل'} — إجمالي {fmtMoney2(inv.total)}، مدفوع {fmtMoney2(inv.paid)}، <span className="font-bold">المتبقي {fmtMoney2(inv.remaining)}</span></span>
                  </div>
                ))
              )}
              {rich.invoices.length > 5 && (
                <div className="text-slate-500 dark:text-slate-400 text-[11px]">و{rich.invoices.length - 5} فواتير أخرى — التفاصيل الكاملة في صفحة البوفيه.</div>
              )}
              {(rich.staffAccounts || []).filter((s) => s.remaining > 0).length > 0 && (
                <div className="text-slate-500 dark:text-slate-400">
                  حسابات الموظفين: {(rich.staffAccounts || []).filter((s) => s.remaining > 0).slice(0, 3).map((s) => `${s.employeeName} (${fmtMoney2(s.remaining)})`).join('، ')}.
                </div>
              )}
              <div className="text-slate-500 dark:text-slate-400 text-[11px]">المستحق من الضيوف مقيّد بأرصدة الفوليو — البوفيه لا يختلط بفوليو الغرف.</div>
            </>
          )}

          {rich.section === 'recipe' && (
            <>
              {rich.recipe ? (
                <>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold">{rich.recipe.nameAr}</span>
                    <span className="text-slate-500 dark:text-slate-400">({rich.recipe.itemType === 'RECIPE' ? 'مرتبط بوصفة' : rich.recipe.itemType === 'STOCK' ? 'مخزني جاهز' : 'غير مخزني'})</span>
                    <span>— سعر البيع {fmtMoney2(rich.recipe.salePrice)}</span>
                    {rich.canSeeProfit && <span>— التكلفة {fmtMoney2(rich.recipe.cost)} — الربح {fmtMoney2(rich.recipe.profit)} (هامش {rich.recipe.margin}%)</span>}
                  </div>
                  {rich.recipe.ingredients.length > 0 && (
                    <div className="text-slate-500 dark:text-slate-400">
                      الوصفة: {rich.recipe.ingredients.map((g) => `${g.nameAr} ${g.quantity.toLocaleString('en-US')} ${g.uom}`).join(' + ')}.
                    </div>
                  )}
                  {rich.recipe.stockAvailable !== null && (
                    <div className={rich.recipe.stockAvailable <= 0 ? 'text-red-600 dark:text-red-400 font-bold' : ''}>
                      المتاح حاليًا: {rich.recipe.stockAvailable <= 0 ? 'صفر حصة — الصنف خلص.' : `${rich.recipe.stockAvailable.toLocaleString('en-US')} حصة.`}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div>قولي اسم الصنف وأنا أجيبلك تكلفته وربحه — مثلًا «تكلفة وصفة الشاي كام؟».</div>
                  {(rich.recipeTop || []).slice(0, 5).map((d) => (
                    <div key={d.id} className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-bold">{d.nameAr}</span>
                      <span>— سعر {fmtMoney2(d.salePrice)}</span>
                      {rich.canSeeProfit && <span>— هامش {d.margin}%</span>}
                    </div>
                  ))}
                </>
              )}
            </>
          )}

          {rich.section === 'staff_accounts' && (
            <>
              {(rich.staffAccounts || []).length === 0 ? (
                <div className="text-slate-500 dark:text-slate-400">مفيش حسابات موظفين في البوفيه حاليًا.</div>
              ) : (
                (rich.staffAccounts || []).filter((s) => s.remaining > 0).slice(0, 8).map((s) => (
                  <div key={s.employeeId} className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold">{s.employeeName}</span>
                    <span>— {s.ordersCount} طلب: إجمالي {fmtMoney2(s.total)}، مدفوع {fmtMoney2(s.paid)}، <span className="font-bold">المتبقي {fmtMoney2(s.remaining)}</span></span>
                  </div>
                ))
              )}
              <div className="text-slate-500 dark:text-slate-400 text-[11px]">تسوية حسابات الموظفين تتم من صفحة البوفيه (تُخصم من الراتب أو تُدفع نقدًا).</div>
            </>
          )}

          {rich.unconvertedCurrencies && rich.unconvertedCurrencies.length > 0 && (
            <div className="text-amber-700 dark:text-amber-300 text-[11px]">
              تنبيه: فيه مستحق بوفيه بعملة {rich.unconvertedCurrencies.join('، ')} لم تُحسب لعدم وجود سعر صرف.
            </div>
          )}
        </div>

        {onNavigate && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800">
            <button
              onClick={() => {
                onNavigate('fb');
                onClose();
              }}
              className="px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
            >
              فتح صفحة البوفيه
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Rich system-help answer: the page, what it does, its tabs, and a nav button (v2). */
function SystemHelpRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: SystemHelpRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  return (
    <div className="mt-2 rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
      <div className="px-2.5 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
        <span>صفحة «{rich.title}»</span>
        {rich.isCurrentPage && (
          <span className="px-1.5 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-200 border border-emerald-200 dark:border-emerald-800 text-[10px]">
            أنت هنا الآن
          </span>
        )}
      </div>
      <div className="px-2.5 py-2 text-[12px] leading-relaxed text-slate-600 dark:text-slate-300">{rich.what}</div>
      {rich.tabs.length > 0 && (
        <div className="px-2.5 pb-2 flex flex-wrap gap-1">
          {rich.tabs.map((t) => (
            <span key={t} className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] text-slate-600 dark:text-slate-300">
              {t}
            </span>
          ))}
        </div>
      )}
      <div className="px-2.5 pb-2">
        {rich.canOpen && onNavigate && !rich.isCurrentPage ? (
          <button
            onClick={() => {
              onNavigate(rich.route as RouteKey);
              onClose();
            }}
            className="px-2.5 py-1 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
          >
            فتح صفحة {rich.title}
          </button>
        ) : !rich.canOpen ? (
          <div className="text-[11px] text-slate-400 dark:text-slate-500">هذه الصفحة ليست من صلاحياتك.</div>
        ) : null}
      </div>
    </div>
  );
}

/** Rich WhatsApp draft (wave-1 item 9): the draft text + copy button + wa.me link. Drafts only — the assistant never sends. */
function WhatsAppRichView({
  rich,
  copyDraft,
  copiedDraft,
  messageId
}: {
  rich: WhatsAppRich;
  copyDraft: (id: number, text: string) => void;
  copiedDraft: number | null;
  messageId: number;
}) {
  const templateTitle =
    rich.template === 'welcome'
      ? 'رسالة ترحيب'
      : rich.template === 'payment'
        ? 'تذكير بالدفع'
        : rich.template === 'pre_arrival'
          ? 'رسالة قبل الوصول'
          : rich.template === 'thankyou'
            ? 'رسالة شكر بعد المغادرة'
            : 'تهنئة عيد ميلاد';
  const fmtMoney2 = (n: number, currency: string) =>
    `${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          مسودة واتساب — {templateTitle}
          {rich.language === 'en' ? ' (بالإنجليزي)' : ''}
        </div>
        {rich.isBlacklisted && (
          <div className="px-2.5 py-1.5 bg-red-50 dark:bg-red-950/40 border-t border-red-100 dark:border-red-900/50 text-[11px] font-bold text-red-700 dark:text-red-300">
            ⚠️ الضيف في القائمة السوداء{rich.blacklistReason ? ` (${rich.blacklistReason})` : ''} — راجع مع المدير قبل ما تبعت.
          </div>
        )}
        <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[12px] text-slate-700 dark:text-slate-200">
          <div className="font-bold">{rich.guestNameAr || rich.guestName}</div>
          <div className="text-slate-500 dark:text-slate-400">
            {rich.roomNumber ? `غرفة ${rich.roomNumber}` : ''}
            {rich.checkInLabel && rich.checkOutLabel ? ` — من ${rich.checkInLabel} لحد ${rich.checkOutLabel}` : ''}
            {rich.vipLabel ? ` — ${rich.vipLabel}` : ''}
            {rich.ownOnly ? ' — حجوزاتك فقط' : ''}
          </div>
          {rich.template === 'payment' && rich.hasDue && (
            <div className="mt-1 font-bold">المتبقي: {fmtMoney2(rich.amountDue, rich.currency)}</div>
          )}
          {rich.template === 'payment' && rich.pendingAmount > 0.01 && (
            <div className="text-[11px] text-amber-700 dark:text-amber-300">
              فيه {fmtMoney2(rich.pendingAmount, rich.currency)} بانتظار الاعتماد — مش محسوب في الرسالة.
            </div>
          )}
          {rich.template === 'pre_arrival' && rich.missingDocs && (
            <div className="text-[11px] text-amber-700 dark:text-amber-300">
              لسه مفيش مستند معتمد للضيف — الرسالة بتطلب منه يجهز البطاقة/الجواز.
            </div>
          )}
          {rich.template === 'birthday' && rich.birthdayDate && !rich.birthdayToday && (
            <div className="text-[11px] text-slate-500 dark:text-slate-400">عيد ميلاده {rich.birthdayDate} — مش النهاردة.</div>
          )}
        </div>
        <div
          dir={rich.language === 'en' ? 'ltr' : 'rtl'}
          className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-900 text-[12px] leading-relaxed text-slate-800 dark:text-slate-100 whitespace-pre-wrap"
        >
          {rich.draft}
        </div>
        <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 flex flex-wrap gap-1.5">
          <button
            onClick={() => copyDraft(messageId, rich.draft)}
            className="px-2.5 py-1 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
          >
            {copiedDraft === messageId ? '✓ اتنسخت' : 'نسخ المسودة'}
          </button>
          {rich.waLink ? (
            <a
              href={rich.waLink}
              target="_blank"
              rel="noreferrer"
              className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white text-[11px] font-bold hover:bg-emerald-700"
            >
              افتح في واتساب
            </a>
          ) : (
            <span className="text-[11px] text-slate-400 dark:text-slate-500 self-center">مفيش رقم تليفون مسجل — مفيش رابط واتساب.</span>
          )}
        </div>
      </div>
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        مسودة جاهزة للنسخ — الإرسال من واتساب نفسه؛ المساعد مببعتش رسايل أبدًا.
      </div>
    </div>
  );
}

/** Rich price-suggestion answer: anchors, suggested rate, channel compare, odd prices. Suggestion only — never changes a price. */
function PriceRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: PriceRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmt = (n: number) => `${n.toLocaleString('en-US')} ${rich.baseCurrency}`;
  const sectionTitle =
    rich.section === 'suggest'
      ? rich.roomNumber
        ? `اقتراح سعر غرفة ${rich.roomNumber} — ${rich.dateLabel}`
        : rich.roomTypeNameAr
          ? `اقتراح سعر ${rich.roomTypeNameAr} — ${rich.dateLabel}`
          : `اقتراحات الأسعار — ${rich.dateLabel}`
      : rich.section === 'weekend'
        ? `أسعار عطلة نهاية الأسبوع — ${rich.weekendDates.map((w) => `${w.weekdayAr} ${w.label}`).join(' و ')}`
        : rich.section === 'channel_compare'
          ? `مقارنة أسعار القنوات — ${rich.dateLabel}`
          : 'أسعار شاذة تحتاج مراجعة';
  const netName = (k: 'direct' | 'booking' | 'airbnb' | null) =>
    k === 'direct' ? 'المباشر' : k === 'booking' ? 'بوكينج دوت كوم' : k === 'airbnb' ? 'إير بي إن بي' : '—';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center gap-1.5 flex-wrap">
          <span>{sectionTitle}</span>
        </div>

        {(rich.section === 'suggest' || rich.section === 'weekend') && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            {rich.suggestions.length === 0 && (
              <div className="text-slate-500 dark:text-slate-400">لا توجد أنواع غرف مسجلة.</div>
            )}
            {(rich.section === 'weekend' ? rich.weekendDates : [{ date: rich.date, label: rich.dateLabel, weekdayAr: '' }]).map((wd) => (
              <div key={wd.date} className="space-y-1">
                {rich.section === 'weekend' && (
                  <div className="font-bold text-slate-700 dark:text-slate-200">
                    {wd.weekdayAr} {wd.label}
                  </div>
                )}
                {rich.suggestions
                  .filter((s) => s.date === wd.date)
                  .map((s) => (
                    <div key={`${s.roomTypeId}-${s.date}`} className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-bold">{s.typeNameAr}</span>
                      <span>
                        — اقترح <span className="font-extrabold">{fmt(s.suggested)}</span> (الأساسي {fmt(s.baseRate)}
                        {s.realizedMedian !== null ? `، المتحقق ${fmt(s.realizedMedian)}` : '، بلا حجوزات سابقة'}
                        {s.channelRate !== null ? `، ${s.channelNameAr} ${fmt(s.channelRate)}` : ''})
                      </span>
                      <span className="text-slate-500 dark:text-slate-400">— {s.ruleAr}</span>
                    </div>
                  ))}
              </div>
            ))}
          </div>
        )}

        {rich.section === 'channel_compare' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            {rich.compare.length === 0 && (
              <div className="text-slate-500 dark:text-slate-400">لا توجد أنواع غرف مسجلة.</div>
            )}
            {rich.compare.map((c) => (
              <div key={c.roomTypeId} className="space-y-0.5">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold">{c.typeNameAr}</span>
                  <span>— المباشر {fmt(c.directBase)} (بلا عمولة)</span>
                </div>
                <div className="text-slate-500 dark:text-slate-400">
                  {c.bookingRate !== null
                    ? `بوكينج ${fmt(c.bookingRate)} (عمولة ${c.bookingCommissionRate}% — الصافي ${fmt(c.bookingNet ?? 0)})`
                    : c.bookingUnconverted
                      ? `بوكينج ${c.bookingUnconverted.rate.toLocaleString('en-US')} ${c.bookingUnconverted.currency} — بلا سعر تحويل محفوظ`
                      : 'بوكينج: مش متسعر في التاريخ ده'}
                  {' — '}
                  {c.airbnbRate !== null
                    ? `إير بي إن بي ${fmt(c.airbnbRate)} (عمولة ${c.airbnbCommissionRate}% — الصافي ${fmt(c.airbnbNet ?? 0)})`
                    : c.airbnbUnconverted
                      ? `إير بي إن بي ${c.airbnbUnconverted.rate.toLocaleString('en-US')} ${c.airbnbUnconverted.currency} — بلا سعر تحويل محفوظ`
                      : 'إير بي إن بي: مش متسعر في التاريخ ده'}
                  {' — '}
                  <span className="font-bold text-slate-700 dark:text-slate-200">الأعلى صافيًا: {netName(c.cheapestNet)}</span>
                </div>
              </div>
            ))}
            <div className="text-slate-500 dark:text-slate-400 text-[11px]">العمولة مصروف (حساب 5205) — بتتسجل على القناة، مش بتتخصم خفيةً من المستحق.</div>
          </div>
        )}

        {rich.section === 'anomalies' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            {rich.anomalies.length === 0 ? (
              <div className="text-slate-500 dark:text-slate-400">مفيش أسعار شاذة دلوقتي — كل الأسعار قريبة من الأساسي.</div>
            ) : (
              rich.anomalies.map((a, i) => (
                <div key={`${a.kind}-${i}`} className="flex items-center gap-1.5 flex-wrap">
                  <span className={a.severity === 'high' ? 'text-red-600 dark:text-red-400 font-bold' : 'text-amber-700 dark:text-amber-300 font-bold'}>
                    {a.severity === 'high' ? '⚠ فرق كبير' : 'فرق متوسط'}
                  </span>
                  {a.kind === 'stay' && (
                    <span>غرفة {a.roomNumber} — الليلة {fmt(a.nightlyRate)} مقابل الأساسي {fmt(a.baseRate)} (فرق {a.deviationPct}%)</span>
                  )}
                  {a.kind === 'override' && (
                    <span>غرفة {a.roomNumber} — سعرها المخصص {fmt(a.nightlyRate)} مقابل سعر النوع {fmt(a.baseRate)} (فرق {a.deviationPct}%)</span>
                  )}
                  {a.kind === 'pending' && <span>{a.note} (فرق {a.deviationPct}%)</span>}
                </div>
              ))
            )}
          </div>
        )}

        {rich.notes.length > 0 && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[11px] text-slate-500 dark:text-slate-400 space-y-1">
            {rich.notes.map((n, i) => (
              <div key={i}>{n}</div>
            ))}
          </div>
        )}
        {rich.unconvertedCurrencies.length > 0 && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-amber-50 dark:bg-amber-900/20 text-[11px] text-amber-700 dark:text-amber-300">
            أسعار بعملة {rich.unconvertedCurrencies.join('، ')} بلا سعر تحويل محفوظ — ما دخلتش في الاقتراح، وما حوّلناش 1:1.
          </div>
        )}
        <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
          ده اقتراح بس — المساعد ما بيغيّرش أي سعر.
        </div>

        {onNavigate && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800">
            <button
              onClick={() => {
                onNavigate('rooms');
                onClose();
              }}
              className="px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
            >
              فتح صفحة الغرف (أنواع الغرف والأسعار)
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Rich deeper-money answer: P&L detail, cash flow, top expense, payables, profit distribution — read-only, GL numbers. */
function MoneyRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: MoneyRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmt = (n: number) =>
    `${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${rich.baseCurrency}`;
  const sectionTitle =
    rich.section === 'pnl_detail'
      ? `تفصيل الربح والخسارة — ${rich.periodLabel}`
      : rich.section === 'cash_flow'
        ? `التدفق النقدي — ${rich.periodLabel}`
        : rich.section === 'top_expense'
          ? `أكبر مصروف — ${rich.periodLabel}`
          : rich.section === 'payables'
            ? 'ذمم الموردين'
            : 'توزيع الأرباح';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center gap-1.5 flex-wrap">
          <span>{sectionTitle}</span>
        </div>

        {rich.section === 'pnl_detail' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span>الإيرادات <span className="font-extrabold">{fmt(rich.totalRevenue ?? 0)}</span></span>
              <span>— المصروفات <span className="font-extrabold">{fmt(rich.totalExpense ?? 0)}</span></span>
              <span>— صافي الربح <span className="font-extrabold">{fmt(rich.netIncome ?? 0)}</span></span>
            </div>
            {rich.revenueRows.length > 0 && (
              <div className="space-y-0.5">
                {rich.revenueRows.map((r) => (
                  <div key={r.code} className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold">{r.nameAr}</span>
                    <span>{fmt(r.amount)}</span>
                  </div>
                ))}
              </div>
            )}
            {rich.expenseRows.length > 0 && (
              <div className="space-y-0.5">
                {rich.expenseRows.map((r) => (
                  <div key={r.code} className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold">{r.nameAr}</span>
                    <span>{fmt(r.amount)}</span>
                  </div>
                ))}
              </div>
            )}
            {rich.otherExpense > 0.005 && (
              <div className="text-slate-500 dark:text-slate-400">مصروفات أخرى {fmt(rich.otherExpense)} (منها الرواتب — لا تظهر مفصّلة).</div>
            )}
          </div>
        )}

        {rich.section === 'cash_flow' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span>الداخل <span className="font-extrabold">{fmt(rich.cashIn ?? 0)}</span></span>
              <span>— الخارج <span className="font-extrabold">{fmt(rich.cashOut ?? 0)}</span></span>
              <span>— الصافي <span className="font-extrabold">{fmt(rich.netCash ?? 0)}</span></span>
            </div>
            {rich.boxRows.length > 0 ? (
              <div className="space-y-0.5">
                {rich.boxRows.map((b) => (
                  <div key={b.boxName} className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold">{b.boxName}</span>
                    <span>داخل {fmt(b.inflow)} — خارج {fmt(b.outflow)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-slate-500 dark:text-slate-400">لا توجد حركة خزنة في هذه الفترة.</div>
            )}
          </div>
        )}

        {rich.section === 'top_expense' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            {rich.topAccount && (
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="font-bold">{rich.topAccount.nameAr}</span>
                <span>— أكبر حساب مصروف: <span className="font-extrabold">{fmt(rich.topAccount.amount)}</span></span>
              </div>
            )}
            {rich.topLine && (
              <div className="flex items-center gap-1.5 flex-wrap">
                <span>أكبر قيد واحد: <span className="font-bold">{fmt(rich.topLine.amount)}</span></span>
                <span className="text-slate-500 dark:text-slate-400">— {rich.topLine.description || rich.topLine.accountNameAr} ({rich.topLine.entryNumber})</span>
              </div>
            )}
            {!rich.topAccount && !rich.topLine && (
              <div className="text-slate-500 dark:text-slate-400">لا توجد مصروفات معتمدة في هذه الفترة.</div>
            )}
            <div className="text-slate-500 dark:text-slate-400">إجمالي مصروفات الفترة {fmt(rich.totalExpense ?? 0)} — من غير الرواتب.</div>
          </div>
        )}

        {rich.section === 'payables' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span>علينا للموردين <span className="font-extrabold">{fmt(rich.payableTotal ?? 0)}</span></span>
              <span className="text-slate-500 dark:text-slate-400">(حساب 2101)</span>
            </div>
            {rich.payableRows.length > 0 ? (
              <div className="space-y-0.5">
                {rich.payableRows.map((r) => (
                  <div key={r.partyName} className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold">{r.partyName}</span>
                    <span>{fmt(r.amount)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-slate-500 dark:text-slate-400">لا توجد ذمم مستحقة للموردين حاليًا.</div>
            )}
            <div className="flex items-center gap-1.5 flex-wrap">
              <span>عمولات قنوات مستحقة <span className="font-extrabold">{fmt(rich.commissionPayable ?? 0)}</span></span>
              <span className="text-slate-500 dark:text-slate-400">(حساب 2110)</span>
            </div>
            {rich.commissionRows.length > 0 && (
              <div className="space-y-0.5">
                {rich.commissionRows.map((r) => (
                  <div key={r.partyName} className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold">{r.partyName}</span>
                    <span>{fmt(r.amount)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {rich.section === 'profit_distribution' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            {rich.distribution ? (
              <>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold">{rich.distribution.number}</span>
                  <span>— {rich.distribution.periodName}</span>
                  <span className="font-bold">{rich.distribution.statusAr}</span>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span>ربح الفترة <span className="font-extrabold">{fmt(rich.distribution.totalProfit)}</span></span>
                  <span>— الموزع <span className="font-extrabold">{fmt(rich.distribution.totalDistributed)}</span></span>
                </div>
                {rich.distribution.lines.length > 0 && (
                  <div className="space-y-0.5">
                    {rich.distribution.lines.map((l) => (
                      <div key={l.partnerName} className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-bold">{l.partnerName}</span>
                        <span>{l.sharePercent}% — {fmt(l.amount)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <div className="text-slate-500 dark:text-slate-400">لا توجد توزيعات أرباح مسجلة بعد.</div>
            )}
            <div className="flex items-center gap-1.5 flex-wrap">
              <span>المستحق للشركاء حتى الآن <span className="font-extrabold">{fmt(rich.partnerPayable ?? 0)}</span></span>
              <span className="text-slate-500 dark:text-slate-400">(حساب 2305)</span>
            </div>
          </div>
        )}

        {rich.notes.length > 0 && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[11px] text-slate-500 dark:text-slate-400 space-y-1">
            {rich.notes.map((n, i) => (
              <div key={i}>{n}</div>
            ))}
          </div>
        )}
        {rich.unconvertedCurrencies.length > 0 && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-amber-50 dark:bg-amber-900/20 text-[11px] text-amber-700 dark:text-amber-300">
            حركة بعملة {rich.unconvertedCurrencies.join('، ')} بلا سعر تحويل محفوظ — ما دخلتش في الإجمالي، وما حوّلناش 1:1.
          </div>
        )}
        <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
          قراءة فقط من الدفتر المحاسبي — المساعد ما بينشرش ولا بيعتمد ولا بيحرّك مالًا.
        </div>

        {onNavigate && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800">
            <button
              onClick={() => {
                onNavigate('accounting');
                onClose();
              }}
              className="px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
            >
              فتح صفحة الحسابات (الأستاذ العام)
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Rich guest-folio answer: folio explanation, why-due, free-upgrade suggestion, preferences — read-only. */
function FolioRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: FolioRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmt = (n: number, cur?: string) =>
    `${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur || rich.currency}`;
  const sectionTitle =
    rich.section === 'explain'
      ? `كشف حساب الضيف — ${rich.bookingNumber}`
      : rich.section === 'why_due'
        ? `ليه عليه كذا؟ — ${rich.bookingNumber}`
        : rich.section === 'upgrade'
          ? 'اقتراح ترقية مجانية'
          : 'تفضيلات الضيف';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center gap-1.5 flex-wrap">
          <span>{sectionTitle}</span>
          {rich.vipLevel !== 'STANDARD' && (
            <span className="px-1.5 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800 text-[10px]">
              {rich.vipLabel === 'VIP' ? 'VIP' : `ذهبي${rich.vipReason ? ` — ${rich.vipReason}` : ''}`}
            </span>
          )}
          {rich.ownOnly && <span className="text-slate-400 dark:text-slate-500">— حجوزاتك فقط</span>}
        </div>
        <div className="px-2 py-1.5 text-[12px] border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug">
          <span className="font-bold">{rich.guestNameAr || rich.guestName}</span>
          <span className="text-slate-500 dark:text-slate-400"> ({rich.guestCode})</span>
          {rich.roomNumber && <span> — غرفة {rich.roomNumber}</span>}
          <span className="text-slate-500 dark:text-slate-400"> ({rich.checkInLabel} → {rich.checkOutLabel})</span>
        </div>
        {rich.isBlacklisted && (
          <div className="px-2 py-1.5 text-[12px] font-bold bg-red-50 dark:bg-red-950/50 text-red-800 dark:text-red-200 border-t border-red-200 dark:border-red-800">
            ⚠ في القائمة السوداء — السبب: {rich.blacklistReason || 'بدون سبب مسجل — راجع المدير'}
          </div>
        )}

        {(rich.section === 'explain' || rich.section === 'why_due') && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            {rich.chargeRows.length > 0 ? (
              <div className="space-y-0.5">
                {rich.chargeRows.map((c, i) => (
                  <div key={i} className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold">{c.label}</span>
                    <span className="text-slate-500 dark:text-slate-400">({c.type})</span>
                    <span>{fmt(c.amount)}</span>
                  </div>
                ))}
                {rich.chargesTruncated > 0 && (
                  <div className="text-slate-500 dark:text-slate-400">و{rich.chargesTruncated} رسوم أخرى في كشف الحساب.</div>
                )}
              </div>
            ) : (
              <div className="text-slate-500 dark:text-slate-400">لا توجد رسوم مسجلة على هذه الفاتورة بعد.</div>
            )}
            <div className="flex items-center gap-1.5 flex-wrap">
              <span>الإجمالي <span className="font-extrabold">{fmt(rich.totalAmount)}</span></span>
              {rich.discountAmount > 0.005 && <span>— خصم <span className="font-bold">{fmt(rich.discountAmount)}</span></span>}
            </div>
            <div className="flex items-center gap-1.5 flex-wrap">
              <span>المدفوع المعتمد <span className="font-bold">{fmt(rich.approvedPaid)}</span></span>
              {rich.creditSpendApproved > 0.005 && <span>— رصيد دائن مستخدم <span className="font-bold">{fmt(rich.creditSpendApproved)}</span></span>}
            </div>
            {rich.pendingAmount > 0.005 && (
              <div>
                معلّق بانتظار الاعتماد <span className="font-bold text-amber-700 dark:text-amber-300">{fmt(rich.pendingAmount)}</span>
                <span className="text-slate-500 dark:text-slate-400"> — لا يُحسب مدفوعًا رسميًا، ولا يُحصَّل مرة أخرى (المغطى منه {fmt(rich.pendingCoveredDue)})</span>
              </div>
            )}
            {rich.creditSpendPending > 0.005 && (
              <div className="text-slate-500 dark:text-slate-400">رصيد دائن معلّق بانتظار الاعتماد {fmt(rich.creditSpendPending)} — لا يُنقص المستحق الرسمي.</div>
            )}
            <div className="flex items-center gap-1.5 flex-wrap">
              <span>المستحق الرسمي <span className="font-bold">{fmt(rich.officialDue)}</span></span>
              <span>— المتبقي القابل للتحصيل من الضيف: <span className={rich.guestDue > 0.005 ? 'font-extrabold text-red-600 dark:text-red-400' : 'font-extrabold'}>{fmt(rich.guestDue)}</span></span>
            </div>
            {rich.creditBalance > 0.005 && (
              <div>رصيد دائن له (منفصل عن الفاتورة): <span className="font-bold">{fmt(rich.creditBalance, rich.baseCurrency)}</span></div>
            )}
            {rich.pendingTopUp > 0.005 && (
              <div className="text-slate-500 dark:text-slate-400">رصيد دائن معلّق بانتظار الاعتماد {fmt(rich.pendingTopUp, rich.baseCurrency)} — لا يُستخدم قبل الاعتماد.</div>
            )}
            {rich.overpayment > 0.005 && (
              <div className="text-slate-500 dark:text-slate-400">زيادة مدفوعة {fmt(rich.overpayment)} تحوّلت لرصيد دائن للضيف (لا تُحسب إيرادًا).</div>
            )}
            {rich.isChannelCollected && (
              <div className="text-amber-700 dark:text-amber-300">تنبيه: هذا الحجز تحصيله من {rich.channelNameAr || 'القناة'} — الضيف لا يدفع الإقامة.</div>
            )}
            {rich.legacyFxUnknown && (
              <div className="text-amber-700 dark:text-amber-300">تنبيه: دفعات بعملة {rich.legacyFxCurrencies.join('، ')} بلا سعر صرف محفوظ — لم تدخل في المدفوع.</div>
            )}
            {rich.payments.length > 0 && (
              <div className="space-y-0.5 pt-1 border-t border-slate-100 dark:border-slate-700/60">
                <div className="font-bold">الدفعات:</div>
                {rich.payments.slice(0, 5).map((p, i) => (
                  <div key={i} className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold">{p.methodLabel}</span>
                    <span>{fmt(p.amount)}</span>
                    <span className="text-slate-500 dark:text-slate-400">({p.statusLabel}{p.direction === 'REFUND' ? ' — استرداد' : ''})</span>
                  </div>
                ))}
                {rich.payments.length > 5 && (
                  <div className="text-slate-500 dark:text-slate-400">و{rich.payments.length - 5} دفعات أخرى.</div>
                )}
              </div>
            )}
          </div>
        )}

        {rich.section === 'upgrade' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            {rich.currentRoom && (
              <div>
                الغرفة الحالية: <span className="font-bold">غرفة {rich.currentRoom.roomNumber} ({rich.currentRoom.typeNameAr})</span>
                <span> — {fmt(rich.currentRoom.nightlyRate)} لليلة</span>
              </div>
            )}
            {rich.candidates.length > 0 ? (
              <div className="space-y-1">
                {rich.candidates.map((c) => (
                  <div key={c.roomNumber} className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold">غرفة {c.roomNumber} ({c.typeNameAr})</span>
                    <span>{fmt(c.nightlyRate)} لليلة</span>
                    <span className="text-slate-500 dark:text-slate-400">
                      — الفرق {fmt(c.diffPerNight)} لليلة ({fmt(c.diffTotal)} للإقامة كلها) — مجانية للضيف
                    </span>
                  </div>
                ))}
                <div className="text-slate-500 dark:text-slate-400">اقتراح بس — الترقية تتم من صفحة الحجوزات، والفرق أعلاه هو ما يتنازل عنه الفندق إن مُنحت مجانًا.</div>
              </div>
            ) : (
              <div className="text-slate-500 dark:text-slate-400">{rich.noUpgradeReason || 'لا توجد ترقية متاحة.'}</div>
            )}
          </div>
        )}

        {rich.section === 'preferences' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
            {rich.preferences.length > 0 ? (
              <div className="space-y-0.5">
                {rich.preferences.map((p, i) => (
                  <div key={i} className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold">{p.label}</span>
                    {p.value && <span>{p.value}</span>}
                    {p.source === 'request' && <span className="text-slate-500 dark:text-slate-400">(طلب مفتوح)</span>}
                    {p.source === 'note' && <span className="text-slate-500 dark:text-slate-400">(ملاحظة)</span>}
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-slate-500 dark:text-slate-400">لا تفضيلات مسجلة لهذا الضيف.</div>
            )}
            <div className="text-slate-500 dark:text-slate-400">
              الزيارات: <span className="font-bold text-slate-700 dark:text-slate-200">{rich.visits}</span>
              {rich.lastVisitLabel !== '—' && <span> — آخر زيارة {rich.lastVisitLabel}</span>}
            </div>
            {rich.openComplaintsCount > 0 && (
              <div className="font-bold text-amber-700 dark:text-amber-300">تنبيه: فيه {rich.openComplaintsCount} شكوى مفتوحة لهذا الضيف.</div>
            )}
          </div>
        )}

        <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
          قراءة فقط — المساعد ما بيغيّرش أي حجز ولا بيسجّل دفعات ولا بيحرّك مالًا.
        </div>

        {onNavigate && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800">
            <button
              onClick={() => {
                onNavigate(rich.section === 'preferences' ? 'guests' : 'reservations');
                onClose();
              }}
              className="px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
            >
              {rich.section === 'preferences' ? 'فتح ملف الضيف' : 'فتح صفحة الحجوزات'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Rich forecasting answer: occupancy forecast, empty nights, peak demand, offer suggestion — estimate + suggestion only, never applied. */
function ForecastRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: ForecastRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmtMoney = (n: number) =>
    `${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${rich.baseCurrency}`;
  const sectionTitle =
    rich.section === 'occupancy'
      ? `الإشغال المتوقع — ${rich.nights[0]?.dateLabel || ''} إلى ${rich.nights[rich.nights.length - 1]?.dateLabel || ''}`
      : rich.section === 'empty_nights'
        ? 'الليالي الفاضية الأسبوع الجاي'
        : rich.section === 'peak'
          ? 'الطلب العالي المتوقع — الأسبوعين الجايين'
          : 'اقتراح عرض لليالي الفاضية';
  const levelBadge = (level: 'empty' | 'normal' | 'peak') =>
    level === 'peak'
      ? { label: 'طلب عالي', cls: 'text-red-600 dark:text-red-400 font-bold' }
      : level === 'empty'
        ? { label: 'فاضية', cls: 'text-amber-700 dark:text-amber-300 font-bold' }
        : { label: 'عادي', cls: 'text-slate-500 dark:text-slate-400' };
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center gap-1.5 flex-wrap">
          <span>{sectionTitle}</span>
        </div>

        <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1.5">
          {rich.nights.length === 0 && (
            <div className="text-slate-500 dark:text-slate-400">لا توجد ليالٍ في النطاق.</div>
          )}
          {rich.nights.map((n) => {
            const badge = levelBadge(n.level);
            return (
              <div key={n.date} className="flex items-center gap-1.5 flex-wrap">
                <span className="font-bold">{n.dateLabel}</span>
                <span>
                  — محجوز {n.bookedPct}% ({n.bookedRooms}/{n.totalRooms})
                  {n.histAvgPct !== null
                    ? `، متوسط نفس اليوم ${n.histAvgPct}%`
                    : '، بلا تاريخ سابق'}
                </span>
                <span>
                  — التوقع <span className="font-extrabold">{n.forecastPct}%</span>
                </span>
                <span className={badge.cls}>{badge.label}</span>
              </div>
            );
          })}
          {rich.avgForecastPct !== null && (
            <div className="text-slate-500 dark:text-slate-400 text-[11px]">
              متوسط التوقع {rich.avgForecastPct}% — التوقع تقدير مش وعد.
            </div>
          )}
        </div>

        {rich.offer && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-emerald-50 dark:bg-emerald-900/20 leading-snug text-[12px] space-y-1">
            <div className="font-bold text-emerald-800 dark:text-emerald-200">
              اقتراح عرض — {rich.offer.dateLabel}
            </div>
            <div>
              خصم {rich.offer.discountPct}% على {rich.offer.typeNameAr}: الليلة {fmtMoney(rich.offer.baseRate)} ←{' '}
              <span className="font-extrabold">{fmtMoney(rich.offer.offerRate)}</span> ({rich.offer.freeRooms} غرفة فاضية، الإشغال المتوقع{' '}
              {rich.offer.forecastPct}%).
            </div>
            <div>
              لو العرض باع غرفة إضافية واحدة بس، الإيراد من الليلة يزيد {fmtMoney(rich.offer.extraRoomRevenue)} بدل صفر لو فضلت فاضية.
            </div>
          </div>
        )}

        {rich.notes.length > 0 && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[11px] text-slate-500 dark:text-slate-400 space-y-1">
            {rich.notes.map((n, i) => (
              <div key={i}>{n}</div>
            ))}
          </div>
        )}
        <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
          تقدير واقتراح بس — المساعد ما بيطبّقش عروض ولا بيغيّر أسعار.
        </div>

        {onNavigate && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800">
            <button
              onClick={() => {
                onNavigate('rooms');
                onClose();
              }}
              className="px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
            >
              فتح صفحة الغرف (أنواع الغرف والأسعار)
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Rich natural-language search answer: result cards with a link to the record. */
function SearchRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: SearchRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const sectionTitle =
    rich.section === 'guest'
      ? `بحث الضيوف — «${rich.query}»`
      : rich.section === 'booking'
        ? `بحث الحجوزات / الفواتير — ${rich.query}`
        : rich.section === 'room'
          ? `حجوزات الغرفة ${rich.query}`
          : rich.section === 'notes'
            ? `ملاحظات الضيوف — «${rich.query}»`
            : `بحث الموظفين — «${rich.query}»`;
  const anyBlacklisted = rich.items.some((i) => i.blacklisted);
  return (
    <div className="mt-2 space-y-2">
      {anyBlacklisted && (
        <div className="rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 px-2 py-1 text-[12px] font-bold text-red-700 dark:text-red-300">
          ⚠ تحذير: من النتائج ضيف في القائمة السوداء — راجع السبب قبل أي تعامل.
        </div>
      )}
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 text-[12px] font-bold">
          {sectionTitle}
          {rich.ownOnly && <span className="text-slate-500 dark:text-slate-400 font-normal"> — حجوزاتك فقط</span>}
        </div>
        {rich.items.length === 0 ? (
          <div className="px-2 py-2 text-[12px] text-slate-500 dark:text-slate-400">لا توجد نتائج.</div>
        ) : (
          rich.items.map((item, idx) => (
            <div key={idx} className="px-2 py-1.5 border-b border-slate-100 dark:border-slate-800 last:border-b-0 flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[12px] font-bold">
                  {item.blacklisted ? '⚠ ' : ''}{item.title}
                  {item.badge && <span className="ms-1 text-[11px] font-normal text-slate-500 dark:text-slate-400">({item.badge})</span>}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 break-words">{item.subtitle}</div>
              </div>
              {onNavigate && (
                <button
                  onClick={() => { onNavigate(item.route); onClose(); }}
                  className="shrink-0 px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
                >
                  فتح السجل
                </button>
              )}
            </div>
          ))
        )}
      </div>
      {rich.total >= 5 && (
        <div className="text-[11px] text-slate-500 dark:text-slate-400">أعرض أول 5 نتائج — حدد الاسم أكتر لو لقيت أكتر من واحد.</div>
      )}
    </div>
  );
}

function OpsRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: OpsRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const sectionTitle =
    rich.section === 'night_audit'
      ? `التدقيق الليلي — ${rich.dateLabel || ''}`
      : rich.section === 'maintenance'
        ? 'الصيانة المتكررة المستحقة'
        : rich.section === 'leaderboard'
          ? `لوحة صدارة النظافة — ${rich.periodLabel || ''}`
          : 'المفقودات';
  const go = (route: RouteKey) => {
    if (onNavigate) { onNavigate(route); onClose(); }
  };
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 text-[12px] font-bold">
          {sectionTitle}
        </div>
        {rich.section === 'night_audit' && rich.checks && (
          <>
            <div className={`px-2 py-1.5 text-[12px] font-bold border-b border-slate-100 dark:border-slate-800 ${rich.ready ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}`}>
              {rich.ready ? '✓ جاهز للإغلاق — لا توجد عوائق' : '⚠ غير جاهز للإغلاق — فيه عوائق'}
            </div>
            {rich.checks.map((c) => (
              <div key={c.label} className="px-2 py-1.5 border-b border-slate-100 dark:border-slate-800 last:border-b-0 flex items-start gap-2">
                <span className="text-[12px]">{c.ok ? '✓' : '⚠'}</span>
                <div className="min-w-0">
                  <div className="text-[12px] font-bold">{c.label}</div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 break-words">{c.detail}</div>
                </div>
              </div>
            ))}
            {onNavigate && (
              <button
                onClick={() => go('shifts')}
                className="w-full px-2 py-1.5 text-[12px] font-bold text-[#0d2a45] dark:text-sky-300 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                فتح صفحة الورديات ←
              </button>
            )}
          </>
        )}
        {rich.section === 'maintenance' && (
          <>
            <div className="px-2 py-1.5 text-[12px] border-b border-slate-100 dark:border-slate-800">
              مستحقة: <b>{rich.preventiveDue ?? 0}</b> · متأخرة: <b>{rich.preventiveOverdue ?? 0}</b> · قادمة (7 أيام): <b>{rich.preventiveUpcoming ?? 0}</b> · طلبات مفتوحة: <b>{rich.openTickets ?? 0}</b>
            </div>
            {(rich.tickets || []).length === 0 ? (
              <div className="px-2 py-2 text-[12px] text-slate-500 dark:text-slate-400">لا توجد مهام صيانة مستحقة.</div>
            ) : (
              rich.tickets!.map((t) => (
                <div key={t.ticketNumber} className="px-2 py-1.5 border-b border-slate-100 dark:border-slate-800 last:border-b-0">
                  <div className="text-[12px] font-bold">
                    {t.ticketNumber} — {t.title}
                    {t.overdue && <span className="ms-1 text-[11px] font-normal text-red-600 dark:text-red-400">(متأخرة)</span>}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 break-words">
                    {t.roomNumber ? `غرفة ${t.roomNumber} · ` : ''}{t.priorityLabel} · {t.statusLabel}{t.scheduledDate ? ` · مجدولة ${t.scheduledDate}` : ''}{t.isPreventive ? ' · دورية' : ''}
                  </div>
                </div>
              ))
            )}
            {onNavigate && (
              <button
                onClick={() => go('housekeeping')}
                className="w-full px-2 py-1.5 text-[12px] font-bold text-[#0d2a45] dark:text-sky-300 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                فتح صفحة النظافة وتجهيز الغرف ←
              </button>
            )}
          </>
        )}
        {rich.section === 'leaderboard' && (
          <>
            {(rich.rows || []).length === 0 ? (
              <div className="px-2 py-2 text-[12px] text-slate-500 dark:text-slate-400">لا توجد نقاط نظافة في هذه الفترة.</div>
            ) : (
              rich.rows!.map((row) => (
                <div key={row.rank} className="px-2 py-1.5 border-b border-slate-100 dark:border-slate-800 last:border-b-0 flex items-center justify-between gap-2">
                  <div className="text-[12px] font-bold">
                    {row.rank === 1 ? '🥇 ' : row.rank === 2 ? '🥈 ' : row.rank === 3 ? '🥉 ' : `${row.rank}. `}
                    {row.name}
                  </div>
                  <div className="text-[12px] font-bold text-slate-500 dark:text-slate-400">{row.points} نقطة ({row.roomsCompleted} غرفة)</div>
                </div>
              ))
            )}
            {rich.myRank !== null && rich.myRank !== undefined && (
              <div className="px-2 py-1.5 text-[11px] text-slate-500 dark:text-slate-400">ترتيبك: {rich.myRank}</div>
            )}
          </>
        )}
        {rich.section === 'lost_found' && (
          <>
            <div className="px-2 py-1.5 text-[12px] border-b border-slate-100 dark:border-slate-800">
              محفوظة: <b>{rich.heldCount ?? 0}</b> · مُستلمة/مُسلَّمة أو مُتلَفة: <b>{(rich.totalCount ?? 0) - (rich.heldCount ?? 0)}</b>
            </div>
            {(rich.items || []).length === 0 ? (
              <div className="px-2 py-2 text-[12px] text-slate-500 dark:text-slate-400">لا توجد مفقودات مسجلة.</div>
            ) : (
              rich.items!.map((item, idx) => (
                <div key={idx} className="px-2 py-1.5 border-b border-slate-100 dark:border-slate-800 last:border-b-0">
                  <div className="text-[12px] font-bold">
                    {item.itemName}
                    <span className="ms-1 text-[11px] font-normal text-slate-500 dark:text-slate-400">({item.statusLabel})</span>
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 break-words">
                    {item.roomNumber ? `غرفة ${item.roomNumber} · ` : ''}وجدها {item.foundByName || '—'} {item.foundAt}{item.claimedByName ? ` · استلمها ${item.claimedByName}` : ''}
                  </div>
                </div>
              ))
            )}
            {onNavigate && (
              <button
                onClick={() => go('housekeeping')}
                className="w-full px-2 py-1.5 text-[12px] font-bold text-[#0d2a45] dark:text-sky-300 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                فتح صفحة النظافة وتجهيز الغرف ←
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** Rich foreign-guest / review reply draft: the draft + copy button.
 * DRAFT ONLY — nothing here sends or publishes anything. */
function ReviewReplyRichView({
  rich,
  copyDraft,
  copiedDraft,
  messageId
}: {
  rich: ReviewReplyRich;
  copyDraft: (id: number, text: string) => void;
  copiedDraft: number | null;
  messageId: number;
}) {
  const sectionTitle =
    rich.section === 'foreign_reply'
      ? 'رد على رسالة ضيف'
      : rich.section === 'farewell'
        ? 'رسالة وداع'
        : rich.section === 'review_negative'
          ? 'رد على تقييم سلبي'
          : rich.section === 'review_positive'
            ? 'رد على تقييم إيجابي'
            : 'رد على تقييم';
  const langSuffix = rich.language === 'en' ? ' (بالإنجليزي)' : rich.language === 'fr' ? ' (بالفرنسي)' : '';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          مسودة — {sectionTitle}
          {langSuffix}
        </div>
        {rich.isBlacklisted && (
          <div className="px-2.5 py-1.5 bg-red-50 dark:bg-red-950/40 border-t border-red-100 dark:border-red-900/50 text-[11px] font-bold text-red-700 dark:text-red-300">
            ⚠️ الضيف في القائمة السوداء{rich.blacklistReason ? ` (${rich.blacklistReason})` : ''} — راجع مع المدير قبل ما تبعت.
          </div>
        )}
        <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[12px] text-slate-700 dark:text-slate-200">
          {rich.guestNameAr || rich.guestName ? (
            <>
              <div className="font-bold">{rich.guestNameAr || rich.guestName}</div>
              <div className="text-slate-500 dark:text-slate-400">
                {rich.roomNumber ? `غرفة ${rich.roomNumber}` : ''}
                {rich.checkInLabel && rich.checkOutLabel ? ` — من ${rich.checkInLabel} لحد ${rich.checkOutLabel}` : ''}
                {rich.vipLabel ? ` — ${rich.vipLabel}` : ''}
                {rich.ownOnly ? ' — حجوزاتك فقط' : ''}
              </div>
            </>
          ) : (
            <div className="text-slate-500 dark:text-slate-400">تقييم عام — غير مرتبط بضيف مسجل</div>
          )}
          {rich.reviewText && (
            <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
              نص التقييم: «{rich.reviewText}»
              {rich.reviewRating !== null ? ` — ${'⭐'.repeat(rich.reviewRating)} ${rich.reviewRating}/5` : ''}
            </div>
          )}
          {!rich.reviewText && (rich.section === 'review_negative' || rich.section === 'review_positive') && (
            <div className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
              مفيش نص تقييم في السؤال — الرد عام. ابعت نص التقييم عشان الرد يرد على النقطة نفسها.
            </div>
          )}
        </div>
        <div
          dir={rich.language === 'ar' ? 'rtl' : 'ltr'}
          className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-900 text-[12px] leading-relaxed text-slate-800 dark:text-slate-100 whitespace-pre-wrap"
        >
          {rich.draft}
        </div>
        <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 flex flex-wrap gap-1.5">
          <button
            onClick={() => copyDraft(messageId, rich.draft)}
            className="px-2.5 py-1 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
          >
            {copiedDraft === messageId ? '✓ اتنسخت' : 'نسخ المسودة'}
          </button>
        </div>
      </div>
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        مسودة جاهزة للنسخ — الإرسال/النشر من حساب الفندق نفسه؛ المساعد مبينشرش حاجة أبدًا.
      </div>
    </div>
  );
}

/** FX / currency + guest exchange (wave-3 item 1) — READ-ONLY rich
 * card: a stored rate, a conversion, the currencies list, or a
 * guest-exchange quote with the front-desk drawer check. The
 * assistant never changes a rate or executes an exchange. */
function FxRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: FxRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const sectionTitle =
    rich.section === 'rate'
      ? 'سعر الصرف'
      : rich.section === 'convert'
        ? 'تحويل عملة'
        : rich.section === 'currencies'
          ? 'عملات الفندق'
          : 'صرافة ضيف';
  const fmt = (n: number, currency: string) =>
    `${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
  const fmtRate = (r: number) => (r >= 1 ? r.toFixed(2) : r.toFixed(4));
  const headline =
    rich.section === 'convert' && rich.amount !== null && rich.convertedAmount !== null && rich.fromCurrency && rich.toCurrency
      ? `${fmt(rich.amount, rich.fromCurrency)} = ${fmt(rich.convertedAmount, rich.toCurrency)}`
      : rich.section === 'exchange' && rich.amount !== null && rich.convertedAmount !== null && rich.fromCurrency && rich.toCurrency
        ? rich.direction === 'FOREIGN_TO_BASE'
          ? `${fmt(rich.amount, rich.fromCurrency)} → ${fmt(rich.convertedAmount, rich.toCurrency)}`
          : `${fmt(rich.amount, rich.toCurrency)} → ${fmt(rich.convertedAmount, rich.fromCurrency)}`
        : rich.rate !== null && rich.fromCurrency && rich.toCurrency
          ? `1 ${rich.fromCurrency} = ${fmtRate(rich.rate)} ${rich.toCurrency}`
          : null;
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {sectionTitle}
          {rich.isManual ? ' — سعر يدوي' : ''}
          {rich.cross ? ' — عبر العملة الأساسية' : ''}
        </div>
        {rich.unknown && (
          <div className="px-2.5 py-1.5 bg-red-50 dark:bg-red-950/40 border-t border-red-100 dark:border-red-900/50 text-[11px] font-bold text-red-700 dark:text-red-300">
            مفيش سعر صرف مخزّن معروف — حدّث الأسعار من صفحة الخزنة قبل ما تعتمد على أي تحويل أو صرافة.
          </div>
        )}
        {rich.stale && !rich.unknown && (
          <div className="px-2.5 py-1.5 bg-amber-50 dark:bg-amber-950/40 border-t border-amber-100 dark:border-amber-900/50 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            ⚠️ السعر ده قديم — آخر تحديث {rich.rateAgeLabel}. حدّث الأسعار من صفحة الخزنة قبل ما تعتمد عليه.
          </div>
        )}
        {headline && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[13px] font-extrabold text-slate-800 dark:text-slate-100" dir="ltr">
            {headline}
          </div>
        )}
        {rich.rate !== null && rich.section !== 'currencies' && (
          <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-500 dark:text-slate-400">
            المصدر: {rich.rateSource || '—'}{rich.rateAgeLabel ? ` — ${rich.rateAgeLabel}` : ''}
          </div>
        )}
        {rich.section === 'currencies' && rich.rows.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.rows.map((row) => (
                <tr key={row.code} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5 font-bold text-slate-700 dark:text-slate-200">{row.nameAr} ({row.code})</td>
                  <td className="px-2 py-1.5 text-slate-500 dark:text-slate-400" dir="ltr">
                    {row.isBase
                      ? 'العملة الأساسية'
                      : !row.known || row.rate === null
                        ? 'مفيش سعر مخزّن'
                        : `1 = ${fmtRate(row.rate)} ${rich.baseCurrency}${row.stale ? ' — ⚠️ قديم' : ''}${row.isManual ? ' — يدوي' : ''}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {rich.section === 'exchange' && rich.drawerNote && (
          <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
            {rich.drawerNote}
          </div>
        )}
        <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 flex flex-wrap gap-1.5">
          {rich.section === 'exchange' ? (
            <button
              onClick={() => { onNavigate?.('frontdesk'); onClose(); }}
              className="px-2.5 py-1 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
            >
              فتح صفحة الاستقبال (الصرافة)
            </button>
          ) : (
            <button
              onClick={() => { onNavigate?.('cash'); onClose(); }}
              className="px-2.5 py-1 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
            >
              فتح صفحة الخزنة (أسعار الصرف)
            </button>
          )}
        </div>
      </div>
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط من أسعار الصرف المخزّنة — المساعد ما بيبدّلش عملة ولا بيثبّت سعر ولا بيحرّك مال أبدًا.
      </div>
    </div>
  );
}

const APPR_METHOD_AR: Record<string, string> = {
  CASH: 'نقدي',
  INSTAPAY: 'إنستا باي',
  VODAFONE: 'فودافون كاش',
  FAWRY: 'فوري',
  CARD: 'بطاقة',
  BANK_TRANSFER: 'تحويل بنكي',
  CHEQUE: 'شيك',
  WALLET: 'محفظة',
  CORPORATE_AR: 'آجل — حساب شركة'
};

function ApprRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: ApprRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const sectionTitle =
    rich.section === 'list'
      ? 'الموافقات المعلقة'
      : rich.section === 'urgent'
        ? 'أهم موافقة معلقة'
        : rich.section === 'by_requester'
          ? 'الموافقات المعلقة حسب المُسجِّل'
          : 'تفاصيل موافقة';
  const fmt = (n: number, currency: string) =>
    `${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
  const methodAr = (key: string | null) => (key ? APPR_METHOD_AR[key] || key : '');
  const flagsOf = (row: ApprRich['rows'][number]) => {
    const out: string[] = [];
    if (row.flags.includes('blocks_checkout')) out.push('⚠️ تحجب مغادرة');
    if (row.flags.includes('old')) out.push(`⚠️ معلقة ${row.ageDays} أيام`);
    if (row.flags.includes('largest')) out.push('أكبر مبلغ معلق');
    return out;
  };
  const totalText =
    rich.totalBase !== null
      ? fmt(rich.totalBase, rich.baseCurrency)
      : rich.totalsByCurrency.map((t) => fmt(t.amount, t.currency)).join(' + ');
  const d = rich.detail;
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {sectionTitle}
          {rich.scope === 'own' ? ' — معلقاتك أنت بس' : ''}
        </div>

        {rich.section === 'detail' && rich.notFoundNumber && (
          <div className="px-2.5 py-1.5 bg-red-50 dark:bg-red-950/40 border-t border-red-100 dark:border-red-900/50 text-[11px] font-bold text-red-700 dark:text-red-300">
            لم أجد موافقة برقم {rich.notFoundNumber} — تأكد من الرقم.
          </div>
        )}

        {rich.section === 'detail' && d && (
          <div className="border-t border-slate-100 dark:border-slate-700/60">
            <div className="px-2.5 py-2 text-[13px] font-extrabold text-slate-800 dark:text-slate-100" dir="ltr">
              {d.requestNumber}
              <span className="ms-2 text-[11px] font-bold text-slate-500 dark:text-slate-400" dir="rtl">
                {d.typeLabel} — {d.statusAr}
              </span>
            </div>
            <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
              <tbody>
                <tr className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5 font-bold text-slate-700 dark:text-slate-200">المبلغ</td>
                  <td className="px-2 py-1.5 text-slate-500 dark:text-slate-400" dir="ltr">{fmt(d.amount, d.currency)}</td>
                </tr>
                {d.methodDisplay && (
                  <tr className="border-t border-slate-100 dark:border-slate-700/60">
                    <td className="px-2 py-1.5 font-bold text-slate-700 dark:text-slate-200">طريقة الدفع</td>
                    <td className="px-2 py-1.5 text-slate-500 dark:text-slate-400">{methodAr(d.methodDisplay)}</td>
                  </tr>
                )}
                {d.cashBoxName && (
                  <tr className="border-t border-slate-100 dark:border-slate-700/60">
                    <td className="px-2 py-1.5 font-bold text-slate-700 dark:text-slate-200">الخزنة</td>
                    <td className="px-2 py-1.5 text-slate-500 dark:text-slate-400">{d.cashBoxName}</td>
                  </tr>
                )}
                <tr className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5 font-bold text-slate-700 dark:text-slate-200">سجّلها</td>
                  <td className="px-2 py-1.5 text-slate-500 dark:text-slate-400">{d.requesterName} — {d.ageLabel}</td>
                </tr>
                {d.reason && (
                  <tr className="border-t border-slate-100 dark:border-slate-700/60">
                    <td className="px-2 py-1.5 font-bold text-slate-700 dark:text-slate-200">السبب</td>
                    <td className="px-2 py-1.5 text-slate-500 dark:text-slate-400">{d.reason}</td>
                  </tr>
                )}
              </tbody>
            </table>
            {d.booking && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                الحجز: {d.booking.number}{d.booking.guestName ? ` — ${d.booking.guestName}` : ''}{d.booking.roomNumber ? ` — غرفة ${d.booking.roomNumber}` : ''}{d.booking.checkIn ? ` — من ${d.booking.checkIn} إلى ${d.booking.checkOut || ''}` : ''}
                <span className="block text-slate-500 dark:text-slate-400">
                  إجمالي الحجز {fmt(d.booking.total, d.currency)} — المحصَّل المعتمد {fmt(d.booking.approvedPaid, d.currency)} — المعلق {fmt(d.booking.pending, d.currency)} — المتبقي {fmt(d.booking.due, d.currency)}
                </span>
              </div>
            )}
            {d.payment && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                الدفعة: {d.payment.number} — {methodAr(d.payment.methodDisplay)}{d.payment.containerName ? ` (${d.payment.containerName})` : ''} — <span dir="ltr">{fmt(d.payment.amount, d.payment.currency)}</span>
                {d.payment.fxRate !== undefined && (
                  <span className="block text-slate-500 dark:text-slate-400">بسعر صرف {d.payment.fxRate}{d.payment.fxSource ? ` (${d.payment.fxSource})` : ''}</span>
                )}
              </div>
            )}
            {d.buffet && (
              <div className="border-t border-slate-100 dark:border-slate-700/60">
                <div className="px-2.5 py-1.5 text-[11px] font-bold text-slate-700 dark:text-slate-200">
                  تحصيل بوفيه ({d.buffet.collectionNumber}) — إجمالي {fmt(d.buffet.ordersTotal, d.currency)}
                </div>
                {d.buffet.orders.map((o) => (
                  <div key={o.orderNumber} className="px-2.5 pb-1.5 text-[11px] text-slate-600 dark:text-slate-300">
                    <div className="font-bold">طلب {o.orderNumber}{o.guestName ? ` — ${o.guestName}` : ''}{o.roomNumber ? ` — غرفة ${o.roomNumber}` : ''} — إجمالي الطلب {fmt(o.orderTotal, d.currency)}</div>
                    <table className="w-full text-[11px] leading-snug mt-0.5">
                      <tbody>
                        {o.items.map((it, i) => (
                          <tr key={i} className="border-t border-slate-100 dark:border-slate-700/60">
                            <td className="px-1 py-1">{it.name} × {it.qty}</td>
                            <td className="px-1 py-1 text-slate-500 dark:text-slate-400" dir="ltr">{fmt(it.unitPrice, d.currency)}</td>
                            <td className="px-1 py-1 font-bold" dir="ltr">{fmt(it.total, d.currency)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))}
              </div>
            )}
            {d.expense && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                المصروف: فئة {d.expense.category} — المستلم {d.expense.payee} — سجّله {d.expense.recordedBy}
              </div>
            )}
            {d.exchange && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                الصرافة: {fmt(d.exchange.fromAmount, d.exchange.fromCurrency)} ← {fmt(d.exchange.toAmount, d.exchange.toCurrency)} — بسعر {d.exchange.rate} — قسيمة {d.exchange.voucherNumber}
              </div>
            )}
            {d.advance && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                السلفة: {d.advance.employeeName} — {fmt(d.advance.amount, d.currency)} على {d.advance.installments} قسط — المتبقي {fmt(d.advance.remaining, d.currency)} — قسيمة {d.advance.voucherNumber}
              </div>
            )}
            {d.payroll && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                مسير رواتب: {d.payroll.runNumber} — شهر {d.payroll.period} — {d.payroll.employeeCount} موظف — إجمالي الصافي {fmt(d.payroll.totalNet, d.currency)}
                <span className="block text-slate-500 dark:text-slate-400">تفاصيل الرواتب الفردية لا تظهر هنا.</span>
              </div>
            )}
            {d.profitDistribution && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                توزيع أرباح: {d.profitDistribution.distributionNumber} — {d.profitDistribution.periodName} — ربح {fmt(d.profitDistribution.totalProfit, d.currency)}، الموزَّع {fmt(d.profitDistribution.totalDistributed, d.currency)}
                {d.profitDistribution.lines.map((l, i) => (
                  <span key={i} className="block text-slate-500 dark:text-slate-400">
                    {l.partnerName}: {l.sharePercent}% = {fmt(l.amount, d.currency)} (سحب {fmt(l.withdrawn, d.currency)}، متبقي {fmt(l.remaining, d.currency)})
                  </span>
                ))}
              </div>
            )}
            {d.partnerWithdrawal && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                سحب أرباح شريك: {d.partnerWithdrawal.partnerName} — {fmt(d.partnerWithdrawal.amount, d.partnerWithdrawal.currency)}{d.partnerWithdrawal.containerName ? ` — من ${d.partnerWithdrawal.containerName}` : ''} — {d.partnerWithdrawal.withdrawalNumber}
              </div>
            )}
            {d.shift && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                استلام وردية: {d.shift.shiftName} — المتوقع {fmt(d.shift.totalExpected, d.currency)}، المعدود {fmt(d.shift.totalCounted, d.currency)}، الفرق {fmt(d.shift.totalDifference, d.currency)}
              </div>
            )}
            {d.discount && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                الخصم: {fmt(d.discount.discount, d.currency)}{d.discount.bookingNumber ? ` على حجز ${d.discount.bookingNumber}` : ''}{d.discount.guestName ? ` (${d.discount.guestName})` : ''}{d.discount.original !== undefined ? ` — الأصل ${fmt(d.discount.original, d.currency)} والنهائي ${fmt(d.discount.final ?? 0, d.currency)}` : ''}
              </div>
            )}
            {d.rateChange && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                تجاوز سعر الغرفة: {d.rateChange.roomNumber ? `غرفة ${d.rateChange.roomNumber}` : ''}{d.rateChange.bookingNumber ? ` — حجز ${d.rateChange.bookingNumber}` : ''}{d.rateChange.guestName ? ` (${d.rateChange.guestName})` : ''} — الأساسي {fmt(d.rateChange.baseNightlyRate, d.rateChange.currency)} لليلة، القديم {fmt(d.rateChange.oldNightlyRate, d.rateChange.currency)}، المطلوب {fmt(d.rateChange.requestedNightlyRate, d.rateChange.currency)} (فرق {fmt(d.rateChange.nightlyDifference, d.rateChange.currency)} لليلة × {d.rateChange.nights} ليالي) — الأثر الكلي {fmt(d.rateChange.totalImpact, d.rateChange.currency)}
              </div>
            )}
            {d.cancelFee && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                رسوم إلغاء حجز: {fmt(d.cancelFee.fee, d.currency)}{d.cancelFee.bookingNumber ? ` — حجز ${d.cancelFee.bookingNumber}` : ''}{d.cancelFee.guestName ? ` (${d.cancelFee.guestName})` : ''}
              </div>
            )}
            {d.journal && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                القيد اليدوي:
                {d.journal.lines.map((l, i) => (
                  <span key={i} className="block text-slate-500 dark:text-slate-400">
                    {l.accountCode} {l.accountName} — مدين {fmt(l.debit, d.currency)} / دائن {fmt(l.credit, d.currency)}
                  </span>
                ))}
              </div>
            )}
            {d.unresolvedNote && (
              <div className="px-2.5 py-1.5 border-t border-amber-100 dark:border-amber-900/50 bg-amber-50 dark:bg-amber-950/40 text-[11px] font-bold text-amber-700 dark:text-amber-300">
                {d.unresolvedNote}
              </div>
            )}
            {d.lastCorrection && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                تصحيح طريقة الدفع: من {methodAr(d.lastCorrection.fromMethod)} إلى {methodAr(d.lastCorrection.toMethod)} — صحّحها {d.lastCorrection.correctedByName} ({d.lastCorrection.correctedAt})
              </div>
            )}
            {d.decisions.length > 0 && (
              <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
                {d.decisions.map((dec, i) => (
                  <span key={i} className="block">
                    قرار سابق: {dec.decision === 'APPROVED' ? 'موافقة' : 'رفض'} من {dec.deciderName} ({dec.decidedAt}){dec.reason ? ` — ${dec.reason}` : ''}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {rich.section !== 'detail' && rich.totalCount > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[13px] font-extrabold text-slate-800 dark:text-slate-100">
            {rich.totalCount === 1 ? 'موافقة واحدة معلقة' : rich.totalCount === 2 ? 'موافقتين معلقتين' : `${rich.totalCount} موافقات معلقة`}
            <span className="block text-[11px] font-bold text-slate-500 dark:text-slate-400">
              الإجمالي المعلق: <span dir="ltr">{totalText}</span>{rich.totalBase !== null ? ' (بالعملة الأساسية)' : ''}
            </span>
          </div>
        )}

        {rich.section === 'urgent' && rich.urgentReason && (
          <div className="px-2.5 py-1.5 border-t border-amber-100 dark:border-amber-900/50 bg-amber-50 dark:bg-amber-950/40 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            ليه دي الأول؟ {rich.urgentReason}
          </div>
        )}

        {rich.section === 'by_requester' && rich.groups.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.groups.map((g) => (
                <tr key={g.requesterName} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5 font-bold text-slate-700 dark:text-slate-200">{g.requesterName}</td>
                  <td className="px-2 py-1.5 text-slate-500 dark:text-slate-400">
                    {g.count === 1 ? 'طلب واحد' : g.count === 2 ? 'طلبين' : `${g.count} طلبات`} — أقدم واحد {g.oldestRequestNumber} (منذ {g.oldestAgeDays === 1 ? 'يوم واحد' : g.oldestAgeDays === 2 ? 'يومين' : g.oldestAgeDays <= 10 ? `${g.oldestAgeDays} أيام` : `${g.oldestAgeDays} يومًا`})
                  </td>
                  <td className="px-2 py-1.5 font-bold text-slate-700 dark:text-slate-200" dir="ltr">
                    {g.totalBase !== null ? fmt(g.totalBase, rich.baseCurrency) : g.totalsByCurrency.map((t) => fmt(t.amount, t.currency)).join(' + ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {(rich.section === 'list' || rich.section === 'urgent') && rich.rows.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.rows.map((row) => (
                <tr key={row.requestNumber} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className="font-bold text-slate-700 dark:text-slate-200" dir="ltr">{row.requestNumber}</span>
                    <span className="block text-slate-700 dark:text-slate-200">
                      {row.typeLabel} — <span dir="ltr">{fmt(row.amount, row.currency)}</span>
                      {row.methodDisplay ? ` — ${methodAr(row.methodDisplay)}` : ''}
                    </span>
                    <span className="block text-slate-500 dark:text-slate-400">
                      {row.requesterName} — {row.ageLabel}
                      {row.bookingNumber ? ` — ${row.bookingNumber}${row.guestName ? ` (${row.guestName})` : ''}` : ''}
                    </span>
                    {flagsOf(row).length > 0 && (
                      <span className="block font-bold text-amber-700 dark:text-amber-300">{flagsOf(row).join(' • ')}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 flex flex-wrap gap-1.5">
          <button
            onClick={() => { onNavigate?.('approvals'); onClose(); }}
            className="px-2.5 py-1 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
          >
            فتح مركز الموافقات
          </button>
        </div>
      </div>
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط من مركز الموافقات — المساعد ما بيوافقش ولا بيرفضش ولا بيصحّحش أي معاملة، والمبلغ المعلق مش مال مؤكد لحد ما المدير يقرر.
      </div>
    </div>
  );
}

function AuditRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: AuditRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const sectionTitle =
    rich.section === 'today'
      ? `إجراءات ${rich.dateLabel} (${rich.date})`
      : rich.section === 'booking_history'
        ? `تاريخ الحجز ${rich.bookingNumber || ''}`
        : rich.section === 'price_change'
          ? `تغييرات سعر غرفة ${rich.roomNumber || ''}`
          : rich.section === 'logins'
            ? `مين دخل على النظام ${rich.dateLabel} (${rich.date})`
            : `قرارات الموافقات ${rich.dateLabel} (${rich.date})`;
  const fmt = (n: number | null) =>
    n === null ? '؟' : n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  const priceVerb = (action: string) =>
    action === 'RATE_CHANGE_REQUESTED'
      ? 'طلب خفض'
      : action === 'RATE_CHANGE_APPROVED'
        ? 'اعتمد خفض'
        : action === 'RATE_CHANGE_REJECTED'
          ? 'رفض خفض'
          : 'غيّر مباشرة';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {sectionTitle}
        </div>

        {rich.notFound && rich.section === 'booking_history' && (
          <div className="px-2.5 py-2 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            مفيش حجز برقم {rich.notFound} في النظام — اتأكد من الرقم وحاول تاني.
          </div>
        )}

        {rich.section === 'booking_history' && rich.bookingHeader && (
          <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-slate-700 dark:text-slate-200">
            {rich.bookingHeader}
          </div>
        )}

        {(rich.section === 'today' || rich.section === 'booking_history') && rich.rows.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.rows.map((row) => (
                <tr key={row.id} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className="font-bold text-slate-700 dark:text-slate-200" dir="ltr">{row.time}</span>
                    <span className="block text-slate-700 dark:text-slate-200">
                      {row.isPayroll ? (
                        <>{row.actionLabel} — مسير {row.entityLabel}{row.payrollPeriod ? ` (شهر ${row.payrollPeriod})` : ''}</>
                      ) : row.message ? (
                        <>{row.message}</>
                      ) : (
                        <>{row.username}: {row.actionLabel}{row.entityLabel ? ` ${row.entityLabel}` : ''}</>
                      )}
                    </span>
                    {!row.isPayroll && !row.message && (
                      <span className="block text-slate-500 dark:text-slate-400">{row.username}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {rich.section === 'price_change' && rich.priceRows.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.priceRows.map((p) => (
                <tr key={p.id} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className="font-bold text-slate-700 dark:text-slate-200">{p.username} {priceVerb(p.action)} سعر الليلة للغرفة {p.roomNumber}</span>
                    <span className="block text-slate-700 dark:text-slate-200" dir="ltr">
                      {fmt(p.oldRate)} → {fmt(p.newRate)}{p.currency ? ` ${p.currency}` : ''}
                      {p.oldHalfDay !== null && p.newHalfDay !== null && p.oldHalfDay !== p.newHalfDay ? ` — نصف اليوم ${fmt(p.oldHalfDay)} → ${fmt(p.newHalfDay)}` : ''}
                    </span>
                    <span className="block text-slate-500 dark:text-slate-400">
                      {p.date} {p.time}{p.bookingNumber ? ` — الحجز ${p.bookingNumber}` : ''}{p.approvalNumber ? ` — الطلب ${p.approvalNumber}` : ''}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {rich.section === 'logins' && rich.loginGroups.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.loginGroups.map((g) => (
                <tr key={g.username} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5 font-bold text-slate-700 dark:text-slate-200">{g.username}</td>
                  <td className="px-2 py-1.5 text-slate-500 dark:text-slate-400">
                    {g.count === 1 ? 'مرة واحدة' : `${g.count} مرات`} — أول دخول <span dir="ltr">{g.firstAt}</span> — آخر دخول <span dir="ltr">{g.lastAt}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {rich.section === 'approval_decisions' && rich.decisions.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.decisions.map((d) => (
                <tr key={d.id} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className={`font-bold ${d.decision === 'rejected' ? 'text-red-700 dark:text-red-300' : 'text-green-700 dark:text-green-300'}`}>
                      {d.decision === 'rejected' ? '✕ رفض' : '✓ وافق على'}{d.requestNumber ? ` ${d.requestNumber}` : ''} ({d.typeLabel})
                    </span>
                    <span className="block text-slate-500 dark:text-slate-400">
                      {d.username} — {d.date} <span dir="ltr">{d.time}</span>{d.selfDecision ? ' — قرار بنفسه (مدير النظام، مسجَّل في التدقيق)' : ''}{d.reason ? ` — السبب: ${d.reason}` : ''}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {rich.totalCount > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[13px] font-extrabold text-slate-800 dark:text-slate-100">
            {rich.section === 'logins'
              ? `${rich.totalLogins === 1 ? 'دخول واحد' : `${rich.totalLogins} دخول`} — ${rich.loginGroups.length === 1 ? 'مستخدم واحد' : `${rich.loginGroups.length} مستخدمين`}`
              : rich.section === 'price_change'
                ? `${rich.totalCount === 1 ? 'تغيير سعر واحد' : `${rich.totalCount} تغييرات سعر`}`
                : rich.section === 'approval_decisions'
                  ? `${rich.totalCount === 1 ? 'قرار واحد' : `${rich.totalCount} قرارات`}`
                  : `${rich.totalCount === 1 ? 'إجراء واحد' : rich.totalCount === 2 ? 'إجراءين' : `${rich.totalCount} إجراء`}`}
          </div>
        )}

        <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 flex flex-wrap gap-1.5">
          <button
            onClick={() => { onNavigate?.('admin'); onClose(); }}
            className="px-2.5 py-1 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
          >
            فتح سجل التدقيق
          </button>
        </div>
      </div>
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط من سجل التدقيق — المساعد ما بينشئش ولا بيعدّلش ولا بيمسحش أي سجل، وصفوف الرواتب بتظهر برقم المسير والشهر بس.
      </div>
    </div>
  );
}

/** Corporate balances (wave-3 item 4): one company's balance, all
 * companies, or what one company paid in a period — read-only, from
 * the folio totals + payment rows of the company's linked bookings.
 * Pending is shown as pending and never counted as paid; a booking
 * in a currency with no stored rate is listed in its own currency
 * and excluded from the base totals (never converted 1:1). */
function CorpRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: CorpRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmt = (n: number | null) =>
    n === null ? '؟' : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sectionTitle =
    rich.section === 'balance' && rich.company
      ? `رصيد ${rich.company.name} (${rich.company.code})`
      : rich.section === 'all'
        ? 'أرصدة الشركات'
        : rich.section === 'paid' && rich.company
          ? `مدفوعات ${rich.company.name} — ${rich.periodLabel}`
          : 'أرصدة الشركات';
  const kindLabel = (kind: string) =>
    kind === 'paid' ? 'دفع' : kind === 'charged' ? 'تحميل آجل' : kind === 'refund' ? 'مرتجع' : 'معلّق';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {sectionTitle}
        </div>

        {rich.notFound && rich.knownCompanies.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            {rich.notFound === 'no-name'
              ? 'أنهي شركة؟ الشركات المسجلة:'
              : rich.candidates.length > 0
                ? `الاسم «${rich.notFound}» بيشاور على أكتر من شركة — أنهِي واحدة؟`
                : `مفيش شركة بالاسم «${rich.notFound}» في النظام. الشركات المسجلة:`}
            <span className="block font-normal text-slate-600 dark:text-slate-300">
              {rich.candidates.length > 0
                ? rich.candidates.map((c) => `${c.name} (${c.code})`).join('، ')
                : rich.knownCompanies.map((c) => `${c.name} (${c.code})`).join('، ')}
            </span>
          </div>
        )}

        {rich.section === 'all' && rich.companies.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.companies.map((c) => (
                <tr key={c.id} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className="font-bold text-slate-700 dark:text-slate-200">{c.name} ({c.code})</span>
                    <span className="block text-slate-700 dark:text-slate-200" dir="ltr">
                      المتبقي {fmt(c.balanceDueBase)} {rich.baseCurrency} — الفواتير {fmt(c.folioTotalBase)} — اتدفع {fmt(c.paidBase)} — اتحمل آجل {fmt(c.chargedBase)} — معلّق {fmt(c.pendingBase)}
                    </span>
                    <span className="block text-slate-500 dark:text-slate-400">
                      {c.bookingCount === 0 ? 'مفيش حجوزات مربوطة' : c.bookingCount === 1 ? `حجز واحد (${c.bookings[0]?.bookingNumber || ''})` : `${c.bookingCount} حجوزات`}
                      {c.creditLimit !== null ? ` — حد الائتمان ${fmt(c.creditLimit)} ${rich.baseCurrency} (${c.creditUsagePct === null ? '؟' : `${c.creditUsagePct.toLocaleString('en-US')}%`})` : ''}
                      {c.overLimit ? ' — ⚠ تجاوز حد الائتمان!' : ''}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {rich.section === 'balance' && rich.company && (
          <>
            <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
              <span className="block">إجمالي الفواتير <b dir="ltr">{fmt(rich.company.folioTotalBase)} {rich.baseCurrency}</b> — اتدفع <b dir="ltr">{fmt(rich.company.paidBase)} {rich.baseCurrency}</b> — اتحمل آجل <b dir="ltr">{fmt(rich.company.chargedBase)} {rich.baseCurrency}</b> — معلّق <b dir="ltr">{fmt(rich.company.pendingBase)} {rich.baseCurrency}</b></span>
              {rich.company.creditLimit !== null && (
                <span className="block text-slate-500 dark:text-slate-400">
                  حد الائتمان {fmt(rich.company.creditLimit)} {rich.baseCurrency} ({rich.company.creditUsagePct === null ? '؟' : `${rich.company.creditUsagePct.toLocaleString('en-US')}%`}){rich.company.overLimit ? ' — ⚠ تجاوز حد الائتمان!' : ''}
                  {rich.company.discountPercent !== null && rich.company.discountPercent > 0 ? ` — خصم الشركة ${rich.company.discountPercent}%` : ''}
                </span>
              )}
            </div>
            {rich.company.bookings.length > 0 && (
              <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
                <tbody>
                  {rich.company.bookings.map((b) => (
                    <tr key={b.bookingNumber} className="border-t border-slate-100 dark:border-slate-700/60">
                      <td className="px-2 py-1.5">
                        <span className="font-bold text-slate-700 dark:text-slate-200" dir="ltr">{b.bookingNumber}</span>
                        <span className="block text-slate-700 dark:text-slate-200">
                          {b.guestName || 'ضيف'}{b.rooms.length > 0 ? ` — غرفة ${b.rooms.join('، ')}` : ''}{b.checkIn && b.checkOut ? ` (${b.checkIn} إلى ${b.checkOut})` : ''}
                        </span>
                        <span className="block text-slate-500 dark:text-slate-400" dir="ltr">
                          الفاتورة {b.folioTotalBase === null ? `${fmt(b.folioTotal)} ${b.currency} (بلا سعر صرف)` : `${fmt(b.folioTotalBase)} ${rich.baseCurrency}`} — المتبقي {b.balanceDueBase === null ? '؟' : `${fmt(b.balanceDueBase)} ${rich.baseCurrency}`}
                          {b.pendingBase > 0 ? ` — معلّق ${fmt(b.pendingBase)} ${rich.baseCurrency}` : ''}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}

        {rich.section === 'paid' && rich.company && (
          <>
            <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
              <span className="block">دفعت في {rich.periodLabel} ({rich.periodStart} إلى {rich.periodEnd}): <b dir="ltr">{fmt(rich.paidTotalBase)} {rich.baseCurrency}</b></span>
              <span className="block text-slate-500 dark:text-slate-400">
                اتحمل عليها آجل شركات {fmt(rich.chargedTotalBase)} {rich.baseCurrency}
                {(rich.refundTotalBase || 0) > 0 ? ` — مرتجعات ${fmt(rich.refundTotalBase)} ${rich.baseCurrency}` : ''}
                {(rich.pendingTotalBase || 0) > 0 ? ` — معلّق ${fmt(rich.pendingTotalBase)} ${rich.baseCurrency}` : ''}
                {' — '}رصيدها المستحق دلوقتي {fmt(rich.company.balanceDueBase)} {rich.baseCurrency}
              </span>
            </div>
            {rich.paidRows.length > 0 && (
              <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
                <tbody>
                  {rich.paidRows.map((p) => (
                    <tr key={`${p.paymentNumber}-${p.kind}`} className="border-t border-slate-100 dark:border-slate-700/60">
                      <td className="px-2 py-1.5">
                        <span className={`font-bold ${p.kind === 'pending' ? 'text-amber-700 dark:text-amber-300' : p.kind === 'refund' ? 'text-red-700 dark:text-red-300' : 'text-slate-700 dark:text-slate-200'}`}>
                          {kindLabel(p.kind)} — {p.methodLabel} <span dir="ltr">{fmt(p.amountBase)} {rich.baseCurrency}</span>
                        </span>
                        <span className="block text-slate-500 dark:text-slate-400">
                          {p.date} — الحجز <span dir="ltr">{p.bookingNumber}</span> ({p.paymentNumber})
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}

        {(rich.section === 'all' || rich.section === 'balance') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[13px] font-extrabold text-slate-800 dark:text-slate-100">
            {rich.section === 'all'
              ? `المتبقي الإجمالي ${fmt(rich.totalBalanceDueBase)} ${rich.baseCurrency} — الفواتير ${fmt(rich.totalFolioBase)} — اتدفع ${fmt(rich.totalPaidBase)} — معلّق ${fmt(rich.totalPendingBase)}`
              : rich.company
                ? `عليها ${fmt(rich.company.balanceDueBase)} ${rich.baseCurrency}${rich.company.guestDueBase !== rich.company.balanceDueBase ? ` — بعد المعلّق ${fmt(rich.company.guestDueBase)} ${rich.baseCurrency}` : ''}`
                : ''}
          </div>
        )}

        {rich.notes.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {rich.notes.map((n, i) => (
              <span key={i} className="block">{n}</span>
            ))}
          </div>
        )}
      </div>
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط من فواتير الحجوزات والمدفوعات — المساعد ما بيغيّرش رصيد ولا بيحرّك فلوس، والمعلّق مش محسوب مدفوع.
      </div>
    </div>
  );
}

/** Partner profit shares (wave-3 item 5) — read-only. */
function ShareRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: ShareRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmt = (n: number) =>
    n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sectionTitle =
    rich.section === 'partner' && rich.partner
      ? `نصيب ${rich.partner.nameAr} (${rich.partner.sharePercent}٪)`
      : rich.section === 'status'
        ? 'توزيعات الأرباح'
        : rich.section === 'withdrawals' && rich.partner
          ? `سحوبات ${rich.partner.nameAr} — ${rich.periodLabel}`
          : 'حصص الشركاء';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {sectionTitle}
        </div>

        {rich.notFound && (rich.knownPartners.length > 0 || rich.notFound === 'no-partners') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            {rich.notFound === 'no-name'
              ? 'أنهي شريك؟ الشركاء المسجلون:'
              : rich.notFound === 'no-partners'
                ? 'مفيش شركاء مسجلين في النظام.'
                : rich.candidates.length > 0
                  ? `الاسم «${rich.notFound}» بيشاور على أكتر من شريك — أنهِي واحد؟`
                  : rich.notFound.startsWith('PD-')
                    ? `مفيش توزيع بالرقم ${rich.notFound} في النظام.`
                    : `مفيش شريك بالاسم «${rich.notFound}» في النظام. الشركاء المسجلون:`}
            <span className="block font-normal text-slate-600 dark:text-slate-300">
              {rich.candidates.length > 0
                ? rich.candidates.map((c) => c.name).join('، ')
                : rich.knownPartners.map((c) => c.name).join('، ')}
            </span>
          </div>
        )}

        {rich.section === 'partner' && rich.partner && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            <span className="block">الموزَّع <b dir="ltr">{fmt(rich.partner.distributed)} {rich.baseCurrency}</b> — المسحوب <b dir="ltr">{fmt(rich.partner.withdrawn)} {rich.baseCurrency}</b> — المتبقي <b dir="ltr">{fmt(rich.partner.remaining)} {rich.baseCurrency}</b> — المتاح <b dir="ltr">{fmt(rich.partner.available)} {rich.baseCurrency}</b></span>
            {rich.partner.pendingWithdrawal > 0 && (
              <span className="block text-amber-700 dark:text-amber-300">
                سحوبات معلّقة (محجوزة — مش محسوبة مسحوبة) {fmt(rich.partner.pendingWithdrawal)} {rich.baseCurrency}
              </span>
            )}
            {!rich.partner.isActive && (
              <span className="block text-slate-500 dark:text-slate-400">الشريك ده موقوف — مستحقه القائم زي ما هو.</span>
            )}
          </div>
        )}

        {rich.section === 'status' && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            <span className="block">مستحق للشركاء (2305) <b dir="ltr">{fmt(rich.payable2305)} {rich.baseCurrency}</b> — أرباح محتجزة متبقية (3102) <b dir="ltr">{fmt(rich.retained3102Credit)} {rich.baseCurrency}</b></span>
            <span className="block text-slate-500 dark:text-slate-400">
              مجموع نسب الشركاء {rich.sharesSum}٪{rich.sharesOk ? ' ✓' : ' — ⚠ لازم يساوي 100٪'}
              {rich.checksOk ? ' — ✓ مطابق للدفتر' : ' — ⚠ فرق مع الدفتر'}
            </span>
          </div>
        )}

        {rich.section === 'status' && rich.distributions.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.distributions.map((d) => (
                <tr key={d.distributionNumber} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className="font-bold text-slate-700 dark:text-slate-200" dir="ltr">{d.distributionNumber}</span>
                    <span className="block text-slate-700 dark:text-slate-200">
                      {d.periodName} — {d.statusAr} — ربح الفترة {fmt(d.totalProfit)} {rich.baseCurrency} — الموزَّع {fmt(d.totalDistributed)} {rich.baseCurrency}
                      {d.journalEntryNumber ? ` — قيد ${d.journalEntryNumber}` : ''}
                    </span>
                    {d.lines.map((l) => (
                      <span key={l.partnerId} className="block text-slate-500 dark:text-slate-400">
                        {l.partnerNameAr} {l.sharePercent}٪ — نصيبه {fmt(l.amount)} {rich.baseCurrency} — مسحوب منها {fmt(l.withdrawn)} {rich.baseCurrency} — متبقٍّ منها {fmt(l.remaining)} {rich.baseCurrency}
                      </span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {rich.section === 'status' && rich.partners.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.partners.map((p) => (
                <tr key={p.id} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className="font-bold text-slate-700 dark:text-slate-200">{p.nameAr} {p.sharePercent}٪{p.isActive ? '' : ' (موقوف)'}</span>
                    <span className="block text-slate-500 dark:text-slate-400" dir="ltr">
                      موزَّع {fmt(p.distributed)} {rich.baseCurrency} — مسحوب {fmt(p.withdrawn)} {rich.baseCurrency}{p.pendingWithdrawal > 0 ? ` — معلّق ${fmt(p.pendingWithdrawal)} ${rich.baseCurrency}` : ''} — متبقٍّ {fmt(p.remaining)} {rich.baseCurrency} — متاح {fmt(p.available)} {rich.baseCurrency}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {rich.section === 'withdrawals' && rich.partner && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            <span className="block">سحب في {rich.periodLabel}: <b dir="ltr">{fmt(rich.withdrawnApprovedTotal)} {rich.baseCurrency}</b> (معتمد ومرحَّل — النقد خرج فعلًا)</span>
            {rich.withdrawnPendingTotal > 0 && (
              <span className="block text-amber-700 dark:text-amber-300">معلّق (محجوز — مش محسوب مسحوب) {fmt(rich.withdrawnPendingTotal)} {rich.baseCurrency}</span>
            )}
            {rich.withdrawnReversedTotal > 0 && (
              <span className="block text-slate-500 dark:text-slate-400">معكوس (النقد رجع) {fmt(rich.withdrawnReversedTotal)} {rich.baseCurrency}</span>
            )}
            <span className="block text-slate-500 dark:text-slate-400">
              رصيده دلوقتي: موزَّع {fmt(rich.partner.distributed)} {rich.baseCurrency} — مسحوب {fmt(rich.partner.withdrawn)} {rich.baseCurrency} — متبقٍّ {fmt(rich.partner.remaining)} {rich.baseCurrency} — متاح {fmt(rich.partner.available)} {rich.baseCurrency}
            </span>
          </div>
        )}

        {rich.section === 'withdrawals' && rich.withdrawals.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.withdrawals.map((w) => (
                <tr key={w.withdrawalNumber} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className={`font-bold ${w.status === 'PENDING_APPROVAL' ? 'text-amber-700 dark:text-amber-300' : w.status === 'REJECTED' ? 'text-red-700 dark:text-red-300' : 'text-slate-700 dark:text-slate-200'}`}>
                      {w.statusAr} — <span dir="ltr">{fmt(w.amount)} {rich.baseCurrency}</span>
                    </span>
                    <span className="block text-slate-500 dark:text-slate-400">
                      {w.date} — {w.withdrawalNumber}{w.containerNameAr ? ` — من حاوية ${w.containerNameAr}` : ''}{w.journalEntryNumber ? ` — قيد ${w.journalEntryNumber}` : ''}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {rich.notes.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {rich.notes.map((n, i) => (
              <span key={i} className="block">{n}</span>
            ))}
          </div>
        )}
      </div>
      {onNavigate && (
        <button
          onClick={() => { onNavigate('profit_distribution'); onClose(); }}
          className="w-full rounded-lg bg-[#0d2a45] px-3 py-1.5 text-[12px] font-bold text-white hover:bg-[#143a5e]"
        >
          فتح صفحة توزيع الأرباح
        </button>
      )}
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط من صفحة توزيع الأرباح والدفتر (2305) — المساعد ما بيوزّعش ولا بيسحب ولا بيعتمد، والمعلّق مش محسوب مسحوب.
      </div>
    </div>
  );
}

/** Guest documents (wave-3 item 6) — read-only. Shows which current
 * guests are missing documents, what one guest is missing, and the
 * pending OCR review queue. No national ID number is ever rendered
 * here — only the guest names already visible in the directory, the
 * document types, and counts. */
const DOC_SLOT_LABEL_AR: Record<string, string> = {
  front: 'بطاقة — الوجه',
  back: 'بطاقة — الظهر',
  passport: 'جواز السفر',
  marriage: 'قسيمة زواج'
};

const DOC_STATUS_LABEL_AR: Record<string, string> = {
  HAS_DOC: 'موجودة',
  NO_DOC: 'بدون وثيقة',
  NEEDS_REVIEW: 'يحتاج مراجعة'
};

function DocGuestLine({ r }: { r: DocGuestRow }) {
  return (
    <span className="block">
      <span className="font-bold text-slate-700 dark:text-slate-200">{r.nameAr}</span>
      {r.roomNumbers.length > 0 && (
        <span className="text-slate-500 dark:text-slate-400"> — غرفة {r.roomNumbers.join('، ')} ({r.stayStatus})</span>
      )}
      {r.roomNumbers.length === 0 && (
        <span className="text-slate-500 dark:text-slate-400"> — بلا إقامة حالية</span>
      )}
      <span className="block text-slate-700 dark:text-slate-200">
        {r.missing.length > 0
          ? <>ناقصه: {r.missing.map((m) => DOC_SLOT_LABEL_AR[m] || m).join('، ')}</>
          : 'مستنداته كاملة ✓'}
      </span>
      {r.pending.length > 0 && (
        <span className="block text-amber-700 dark:text-amber-300">
          بانتظار المراجعة: {r.pending.map((m) => DOC_SLOT_LABEL_AR[m] || m).join('، ')} — المسح المعلق لسه مش مستند مؤكد
        </span>
      )}
    </span>
  );
}

function DocRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: DocRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const sectionTitle =
    rich.section === 'missing'
      ? `النزلاء الناقصهم مستندات (${rich.totalMissing} من ${rich.totalActiveGuests})`
      : rich.section === 'pending'
        ? `مستندات معلّقة للمراجعة (${rich.pendingTotal})`
        : rich.guest
          ? `مستندات ${rich.guest.nameAr}`
          : 'مستندات الضيوف';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {sectionTitle}
        </div>

        {rich.notFound && rich.notFound !== 'no-name' && !rich.notFound.startsWith('room-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            {rich.notFound === 'no-partners'
              ? 'مفيش ضيوف مسجلين في النظام.'
              : `مفيش ضيف بالاسم «${rich.notFound}» في النظام.`}
            {rich.knownGuests.length > 0 && (
              <span className="block font-normal text-slate-600 dark:text-slate-300">
                النزلاء الحاليون: {rich.knownGuests.map((c) => c.name).join('، ')}
              </span>
            )}
          </div>
        )}
        {rich.notFound && rich.notFound.startsWith('room-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            الغرفة {rich.notFound.slice(5)} مفيش فيها نزيل حالي — لا مقيم ولا وصول.
          </div>
        )}
        {rich.notFound === 'no-name' && rich.guests.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
            أنهِي ضيف؟ النزلاء الحاليون الناقصهم مستندات:
          </div>
        )}

        {rich.section === 'guest' && rich.guest && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            <DocGuestLine r={rich.guest} />
            <span className="block text-slate-500 dark:text-slate-400">
              حالة المستندات في صفحة الضيوف: {DOC_STATUS_LABEL_AR[rich.guest.docStatus] || rich.guest.docStatus}
              {rich.guest.documentType === 'PASSPORT' ? ' — جواز سفر' : ' — بطاقة قومية'}
              {rich.guest.spouseOnFile ? ' — اسم الزوج/الزوجة مسجل (قسيمة الزواج مطلوبة)' : ''}
            </span>
          </div>
        )}

        {rich.section === 'guest' && rich.guests.length > 1 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            <span className="block font-bold text-slate-600 dark:text-slate-300">ضيوف آخرون في نفس الإقامة:</span>
            {rich.guests.filter((g) => g.id !== rich.guest?.id).map((g) => (
              <DocGuestLine key={g.id} r={g} />
            ))}
          </div>
        )}

        {rich.section === 'missing' && rich.guests.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.guests.map((g) => (
                <tr key={g.id} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <DocGuestLine r={g} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {rich.section === 'missing' && rich.guests.length === 0 && rich.totalActiveGuests > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            كل النزلاء الحاليين ({rich.totalActiveGuests}) مستنداتهم كاملة ✓ — مفيش حد ناقصه مستند.
          </div>
        )}
        {rich.section === 'missing' && rich.totalActiveGuests === 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            مفيش نزلاء حاليين في الفندق دلوقتي.
          </div>
        )}

        {rich.section === 'pending' && rich.pending.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.pending.map((d) => (
                <tr key={d.id} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className="font-bold text-slate-700 dark:text-slate-200">#{d.id} — {d.docTypeLabel}</span>
                    <span className="block text-slate-500 dark:text-slate-400">
                      {d.guestName ? `ضيف: ${d.guestName}` : 'غير مربوط بضيف'} — مسحها {d.scannedByName} — {d.createdAt}
                      {d.confidence > 0 ? ` — ثقة ${Math.round(d.confidence)}٪` : ''}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {rich.section === 'pending' && rich.pending.length === 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            مفيش مستندات معلّقة للمراجعة دلوقتي.
          </div>
        )}
        {rich.section === 'pending' && rich.pendingTotal > rich.pending.length && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-500 dark:text-slate-400">
            أقدم {rich.pending.length} من {rich.pendingTotal} معروضين — الباقي في صفحة الضيوف («مسودات معلقة»).
          </div>
        )}

        {rich.notes.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {rich.notes.map((n, i) => (
              <span key={i} className="block">{n}</span>
            ))}
          </div>
        )}
      </div>
      {onNavigate && (
        <button
          onClick={() => { onNavigate('guests'); onClose(); }}
          className="w-full rounded-lg bg-[#0d2a45] px-3 py-1.5 text-[12px] font-bold text-white hover:bg-[#143a5e]"
        >
          فتح صفحة الضيوف
        </button>
      )}
      {onNavigate && rich.section === 'pending' && (
        <button
          onClick={() => { onNavigate('ocr'); onClose(); }}
          className="w-full rounded-lg border border-slate-300 dark:border-slate-600 px-3 py-1.5 text-[12px] font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
        >
          فتح صفحة المسح (OCR) للمراجعة
        </button>
      )}
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط من صفحة الضيوف والمسح — المساعد ما بيطلبش مستند ولا بيغيّر حالة أي مستند، والمسح المعلق لسه مش مستند مؤكد.
      </div>
    </div>
  );
}

function PrepRowLine({ r }: { r: PrepArrivalRow }) {
  return (
    <span className="block">
      <span className="font-bold text-slate-700 dark:text-slate-200">
        {r.guestName} — غرفة {r.roomNumber} ({r.roomTypeNameAr}، {r.nights} {r.nights === 1 ? 'ليلة' : 'ليالٍ'})
      </span>
      <span className="block text-slate-500 dark:text-slate-400">
        {r.ready ? 'جاهز ✓' : '⚠ يحتاج تجهيز'}
        {r.guestDue > 0.01
          ? ` — متبقي عليه ${r.guestDue.toLocaleString('en-US')} ${r.currency}${r.pendingCoveredDue > 0.01 ? ` (منها ${r.pendingCoveredDue.toLocaleString('en-US')} معلّق)` : ''}`
          : ' — لا متبقي عليه'}
      </span>
    </span>
  );
}

function PrepRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: PrepRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const sectionTitle =
    rich.section === 'arrivals'
      ? `وصولات ${rich.dateLabel} (${rich.totalArrivals})`
      : rich.guest
        ? `تجهيز وصول ${rich.guest.guestName}`
        : 'تجهيز الوصول';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {sectionTitle}
          {rich.section === 'arrivals' && rich.totalArrivals > 0 && (
            <span className="font-normal"> — {rich.readyCount} جاهز، {rich.needsAttentionCount} يحتاج متابعة</span>
          )}
        </div>

        {rich.notFound && rich.notFound !== 'no-name' && !rich.notFound.startsWith('room-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            {`مفيش ضيف بالاسم «${rich.notFound}» في النظام.`}
            {rich.knownGuests.length > 0 && (
              <span className="block font-normal text-slate-600 dark:text-slate-300">
                الوصولات: {rich.knownGuests.map((c) => c.name).join('، ')}
              </span>
            )}
          </div>
        )}
        {rich.notFound && rich.notFound.startsWith('room-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            الغرفة {rich.notFound.slice(5)} مفيش فيها وصول قادم ولا نزيل حالي.
          </div>
        )}
        {rich.notFound === 'no-name' && rich.arrivals.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
            أنهِي ضيف؟ وصولات {rich.dateLabel}:
          </div>
        )}

        {rich.section === 'guest' && rich.guest && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            <PrepRowLine r={rich.guest} />
            <span className="block mt-1 font-bold text-slate-600 dark:text-slate-300">قائمة التجهيز:</span>
            {rich.guest.checks.map((c) => (
              <span key={c.key} className="block text-slate-600 dark:text-slate-300">
                • {c.label}: {c.detail}
              </span>
            ))}
          </div>
        )}

        {rich.section === 'arrivals' && rich.arrivals.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.arrivals.map((r) => (
                <tr key={r.bookingId} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <PrepRowLine r={r} />
                    <span className="block text-slate-500 dark:text-slate-400">
                      {r.checks.filter((c) => !c.ok).map((c) => `${c.label}: ${c.detail}`).join('؛ ') || 'كل حاجة جاهزة ✓'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {rich.section === 'arrivals' && rich.arrivals.length === 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            مفيش وصولات يوم {rich.dateLabel}.
          </div>
        )}

        {rich.notes.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {rich.notes.map((n, i) => (
              <span key={i} className="block">{n}</span>
            ))}
          </div>
        )}
      </div>
      {onNavigate && (
        <button
          onClick={() => { onNavigate('reservations'); onClose(); }}
          className="w-full rounded-lg bg-[#0d2a45] px-3 py-1.5 text-[12px] font-bold text-white hover:bg-[#143a5e]"
        >
          فتح صفحة الحجوزات
        </button>
      )}
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط من الحجوزات والضيوف والنظافة — المساعد ما بيغيّرش حجز ولا بيسكّن حد ولا بيبعت رسالة، والدفعة المقدمة مش شرط للتسكين.
      </div>
    </div>
  );
}

function BirthdayRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: BirthdayRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const months = ['', 'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
  const dayMonth = (iso: string) => {
    if (!iso) return '';
    const [, m, d] = iso.split('-');
    return `${Number(d)} ${months[Number(m)] || ''}`.trim();
  };
  const sectionTitle =
    rich.section === 'today'
      ? `عيد ميلاد النهاردة (${rich.dateLabel}) (${rich.total})`
      : rich.section === 'yesterday'
        ? `عيد ميلاد امبارح (${rich.dateLabel}) (${rich.total})`
        : rich.section === 'week'
          ? `أعياد ميلاد الأسبوع (${rich.weekStartLabel} – ${rich.weekEndLabel}) (${rich.total})`
          : rich.guest
            ? `عيد ميلاد ${rich.guest.guestName}`
            : 'عيد ميلاد الضيف';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {sectionTitle}
        </div>

        {rich.notFound && rich.notFound !== 'no-name' && !rich.notFound.startsWith('room-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            {`مفيش ضيف بالاسم «${rich.notFound}» في النظام.`}
            {rich.knownGuests.length > 0 && (
              <span className="block font-normal text-slate-600 dark:text-slate-300">
                عيد ميلاد النهاردة: {rich.knownGuests.map((c) => c.name).join('، ')}
              </span>
            )}
          </div>
        )}
        {rich.notFound && rich.notFound.startsWith('room-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            الغرفة {rich.notFound.slice(5)} مفيش فيها وصول قادم ولا نزيل حالي.
          </div>
        )}
        {rich.notFound === 'no-name' && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
            أنهِي ضيف؟ قولي الغرفة أو الاسم أو رقم الحجز.
          </div>
        )}

        {rich.section === 'guest' && rich.guest && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            {rich.guest.hasDob ? (
              <>
                <span className="block text-[14px] font-bold">{rich.guest.birthdayLabel}</span>
                <span className="block text-slate-600 dark:text-slate-300">
                  {rich.guest.daysUntil === 0 ? 'عيد ميلاده النهاردة!' : rich.guest.daysUntil !== null ? `بعد ${rich.guest.daysUntil} ${rich.guest.daysUntil === 1 ? 'يوم' : 'أيام'}` : ''}
                </span>
              </>
            ) : (
              <span className="block font-bold text-amber-700 dark:text-amber-300">مفيش تاريخ ميلاد مسجل له في النظام.</span>
            )}
            {rich.guest.roomNumber ? (
              <span className="block mt-1 text-slate-600 dark:text-slate-300">
                غرفة {rich.guest.roomNumber} ({rich.guest.roomTypeNameAr}، {rich.guest.stayStatus === 'CHECKED_IN' ? 'مقيم' : 'وصول'} {dayMonth(rich.guest.checkIn)} → {dayMonth(rich.guest.checkOut)})
              </span>
            ) : (
              <span className="block mt-1 text-slate-600 dark:text-slate-300">مفيش له إقامة حالية أو قادمة.</span>
            )}
          </div>
        )}

        {rich.section !== 'guest' && rich.birthdays.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.birthdays.map((r) => (
                <tr key={r.guestId} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className="font-bold">{r.guestName}</span>
                    <span className="text-slate-500 dark:text-slate-400"> — {r.birthdayLabel} ({r.whenLabel}) — غرفة {r.roomNumber} ({r.roomTypeNameAr})</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {rich.section !== 'guest' && rich.birthdays.length === 0 && !rich.notFound && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            مفيش ضيف عيد ميلاده في الفترة دي من المقيمين والقادمين.
          </div>
        )}

        {rich.notes.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {rich.notes.map((n, i) => (
              <span key={i} className="block">{n}</span>
            ))}
          </div>
        )}
      </div>
      {onNavigate && (
        <button
          onClick={() => { onNavigate('guests'); onClose(); }}
          className="w-full rounded-lg bg-[#0d2a45] px-3 py-1.5 text-[12px] font-bold text-white hover:bg-[#143a5e]"
        >
          فتح صفحة الضيوف
        </button>
      )}
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط من ملفات الضيوف — اليوم والشهر بس؛ سنة الميلاد والرقم القومي لا يظهران أبدًا، والمساعد ما بيبعتش تهنئة.
      </div>
    </div>
  );
}

function ComplaintRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: ComplaintRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const months = ['', 'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
  const dayMonth = (iso: string) => {
    if (!iso) return '';
    const [, m, d] = iso.split('-');
    return `${Number(d)} ${months[Number(m)] || ''}`.trim();
  };
  const openRows = rich.complaints.filter((r) => r.status !== 'RESOLVED');
  const resolvedRows = rich.complaints.filter((r) => r.status === 'RESOLVED');
  const sectionTitle =
    rich.section === 'open'
      ? `شكاوى مفتوحة (${rich.total})`
      : rich.section === 'today'
        ? `اللي اشتكوا النهاردة (${rich.dateLabel}) (${rich.total})`
        : rich.section === 'yesterday'
          ? `اللي اشتكوا امبارح (${rich.dateLabel}) (${rich.total})`
          : rich.guest
            ? `شكاوى ${rich.guest.guestName}`
            : 'شكاوى الضيف';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {sectionTitle}
        </div>

        {rich.notFound && rich.notFound !== 'no-name' && !rich.notFound.startsWith('room-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            {`مفيش ضيف بالاسم «${rich.notFound}» في النظام.`}
            {rich.knownGuests.length > 0 && (
              <span className="block font-normal text-slate-600 dark:text-slate-300">
                الشكاوى المفتوحة حاليًا: {rich.knownGuests.map((c) => c.name).join('، ')}
              </span>
            )}
          </div>
        )}
        {rich.notFound && rich.notFound.startsWith('room-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            الغرفة {rich.notFound.slice(5)} مفيش فيها وصول قادم ولا نزيل حالي.
          </div>
        )}
        {rich.notFound === 'no-name' && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
            أنهِي ضيف؟ قولي الغرفة أو الاسم أو رقم الحجز.
          </div>
        )}

        {rich.section === 'guest' && rich.guest && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            <span className="block font-bold">
              {rich.guest.openCount} مفتوحة
              {rich.guest.resolvedCount > 0 ? ` • ${rich.guest.resolvedCount} تم حلها` : ''}
            </span>
            {rich.guest.roomNumber ? (
              <span className="block mt-1 text-slate-600 dark:text-slate-300">
                غرفة {rich.guest.roomNumber} ({rich.guest.roomTypeNameAr}، {rich.guest.stayStatus === 'CHECKED_IN' ? 'مقيم' : 'وصول'} {dayMonth(rich.guest.checkIn)} → {dayMonth(rich.guest.checkOut)})
              </span>
            ) : (
              <span className="block mt-1 text-slate-600 dark:text-slate-300">بلا إقامة حالية أو قادمة.</span>
            )}
          </div>
        )}

        {rich.section !== 'guest' && rich.complaints.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.complaints.map((r) => (
                <tr key={r.noteId} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className="font-bold">{r.guestName}</span>
                    <span className="text-slate-500 dark:text-slate-400"> — {r.roomNumber ? `غرفة ${r.roomNumber}` : 'بلا إقامة حالية'} — «{r.title}» ({r.statusAr}، {r.ageLabel}، {r.createdLabel})</span>
                    {r.details && (
                      <span className="block text-slate-600 dark:text-slate-300">{r.details}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {rich.section === 'guest' && openRows.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {openRows.map((r) => (
                <tr key={r.noteId} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className="font-bold">«{r.title}»</span>
                    <span className="text-slate-500 dark:text-slate-400"> ({r.statusAr}، {r.ageLabel}، {r.createdLabel})</span>
                    {r.details && (
                      <span className="block text-slate-600 dark:text-slate-300">{r.details}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {rich.section === 'guest' && resolvedRows.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            <span className="block font-bold">تم حلها قبل كده ({resolvedRows.length}):</span>
            {resolvedRows.map((r) => (
              <span key={r.noteId} className="block text-slate-600 dark:text-slate-300">
                «{r.title}» ({r.ageLabel}، {r.createdLabel})
              </span>
            ))}
          </div>
        )}
        {rich.complaints.length === 0 && !rich.notFound && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            مفيش شكاوى في الفترة دي.
          </div>
        )}

        {rich.notes.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {rich.notes.map((n, i) => (
              <span key={i} className="block">{n}</span>
            ))}
          </div>
        )}
      </div>
      {onNavigate && (
        <button
          onClick={() => { onNavigate('guests'); onClose(); }}
          className="w-full rounded-lg bg-[#0d2a45] px-3 py-1.5 text-[12px] font-bold text-white hover:bg-[#143a5e]"
        >
          فتح صفحة الضيوف
        </button>
      )}
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط من ملفات الضيوف — المساعد ما بيفتحش ولا بيقفل ولا بيعدّل شكوى؛ الشكاوى بتتسجل وتتقفل من ملف الضيف.
      </div>
    </div>
  );
}

const POLICE_MISSING_LABEL: Record<string, string> = {
  passport: 'جواز السفر (مسح معتمد)',
  nationality: 'الجنسية',
  dob: 'تاريخ الميلاد'
};

function PoliceRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: PoliceRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const sectionTitle =
    rich.section === 'list'
      ? `الأجانب الحاليون (${rich.totalForeign}) — جاهز: ${rich.totalReady} • ناقصهم: ${rich.totalNotReady}`
      : rich.section === 'missing'
        ? `اللي ناقص للتسجيل (${rich.totalNotReady} من ${rich.totalForeign})`
        : rich.guest
          ? `تسجيل ${rich.guest.nameAr}`
          : 'تسجيل الضيف';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {sectionTitle}
        </div>

        {rich.notFound && rich.notFound !== 'no-name' && !rich.notFound.startsWith('room-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            {`مفيش ضيف بالاسم «${rich.notFound}» في النظام.`}
            {rich.knownGuests.length > 0 && (
              <span className="block font-normal text-slate-600 dark:text-slate-300">
                الأجانب الحاليون: {rich.knownGuests.map((c) => c.name).join('، ')}
              </span>
            )}
          </div>
        )}
        {rich.notFound && rich.notFound.startsWith('room-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            الغرفة {rich.notFound.slice(5)} مفيش فيها وصول قادم ولا نزيل حالي.
          </div>
        )}
        {rich.notFound === 'no-name' && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
            أنهِي ضيف؟ قولي الغرفة أو الاسم أو رقم الحجز.
          </div>
        )}

        {rich.section === 'guest' && rich.guest && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            <span className="block font-bold">
              {rich.guest.isForeign
                ? rich.guest.ready
                  ? 'جاهز للتسجيل ✓'
                  : `ناقصه للتسجيل: ${rich.guest.missing.map((m) => POLICE_MISSING_LABEL[m]).join('، ')}`
                : 'مصري — لا يحتاج تسجيل شرطة'}
            </span>
            {rich.guest.roomNumbers.length > 0 ? (
              <span className="block mt-1 text-slate-600 dark:text-slate-300">
                غرفة {rich.guest.roomNumbers.join('، ')} ({rich.guest.stayStatus})
                {rich.guest.nationality ? ` — ${rich.guest.nationality}` : ' — الجنسية غير مسجلة'}
              </span>
            ) : (
              <span className="block mt-1 text-slate-600 dark:text-slate-300">
                بلا إقامة حالية أو قادمة{rich.guest.nationality ? ` — ${rich.guest.nationality}` : ''}.
              </span>
            )}
            {rich.guest.pendingPassport && !rich.guest.hasPassport && (
              <span className="block mt-1 text-amber-700 dark:text-amber-300">
                جواز سفره بانتظار المراجعة — لازم يتراجع ويعتمد من صفحة المسح الأول.
              </span>
            )}
          </div>
        )}

        {rich.section !== 'guest' && rich.guests.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.guests.map((r) => (
                <tr key={r.id} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className="font-bold">{r.nameAr}</span>
                    <span className="text-slate-500 dark:text-slate-400">
                      {' — '}
                      {r.roomNumbers.length > 0 ? `غرفة ${r.roomNumbers.join('، ')} (${r.stayStatus})` : 'بلا إقامة حالية'}
                      {r.nationality ? ` — ${r.nationality}` : ' — الجنسية غير مسجلة'}
                      {' — '}
                      {r.ready ? 'جاهز للتسجيل ✓' : `ناقصه: ${r.missing.map((m) => POLICE_MISSING_LABEL[m]).join('، ')}`}
                    </span>
                    {r.pendingPassport && !r.hasPassport && (
                      <span className="block text-amber-700 dark:text-amber-300">جواز سفره بانتظار المراجعة.</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {rich.section === 'missing' && rich.guests.length === 0 && rich.totalForeign > 0 && !rich.notFound && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            مفيش حاجة ناقصة للتسجيل — كل الأجانب الحاليين جاهزين ✓.
          </div>
        )}
        {rich.section !== 'missing' && rich.guests.length === 0 && !rich.notFound && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            مفيش ضيوف أجانب حاليين في الفندق دلوقتي.
          </div>
        )}

        {rich.section === 'missing' && rich.totalForeign > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            <span className="block font-bold">العدد حسب اللي ناقص:</span>
            <span className="block text-slate-600 dark:text-slate-300">
              جواز السفر: {rich.missingPassport} • الجنسية غير مسجلة: {rich.missingNationality} • تاريخ الميلاد غير مسجل: {rich.missingDob}
            </span>
          </div>
        )}
        {rich.notes.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {rich.notes.map((n, i) => (
              <span key={i} className="block">{n}</span>
            ))}
          </div>
        )}
      </div>
      {onNavigate && (
        <button
          onClick={() => { onNavigate('guests'); onClose(); }}
          className="w-full rounded-lg bg-[#0d2a45] px-3 py-1.5 text-[12px] font-bold text-white hover:bg-[#143a5e]"
        >
          فتح صفحة الضيوف
        </button>
      )}
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        جاهزية التسجيل فقط — النظام لا يسجّل هل تم تقديم استمارة الشرطة فعلًا؛ جواز السفر لا يُعرض رقمه أبدًا.
      </div>
    </div>
  );
}

const LAUNDRY_STATUS_LABEL: Record<string, string> = {
  RECEIVED: 'تم الاستلام',
  PROCESSING: 'قيد الغسيل',
  READY: 'جاهز — عاد للاستقبال',
  DELIVERED: 'تم التسليم',
  CANCELLED: 'ملغي'
};

const TOUR_STATUS_LABEL: Record<string, string> = {
  CONFIRMED: 'مؤكدة',
  COMPLETED: 'تمت',
  CANCELLED: 'ملغاة'
};

function LaundryRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: LaundryRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmtMoney = (n: number) =>
    Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sectionTitle =
    rich.section === 'open'
      ? `الغسيل اللي لسه مخلصش (${rich.totalOpen}) — مستلم: ${rich.byStatus.RECEIVED} • قيد الغسيل: ${rich.byStatus.PROCESSING} • جاهز: ${rich.byStatus.READY}`
      : rich.section === 'prices'
        ? `أسعار الغسيل (${rich.services.length})`
        : rich.section === 'order' && rich.order
          ? `طلب الغسيل ${rich.order.orderNumber} — ${LAUNDRY_STATUS_LABEL[rich.order.status] || rich.order.status}`
          : rich.orders.length > 0 && rich.orders[0].roomNumber
            ? `غسيل الغرفة ${rich.orders[0].roomNumber} (${rich.orders.length} طلب)`
            : 'غسيل الضيف';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {sectionTitle}
        </div>

        {rich.notFound && rich.notFound !== 'no-name' && !rich.notFound.startsWith('room-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            {rich.section === 'order'
              ? `مفيش طلب غسيل بالرقم ${rich.notFound} في النظام.`
              : rich.section === 'prices'
                ? `مفيش خدمة غسيل باسم «${rich.notFound}» — دي قائمة الأسعار الحالية.`
                : `مفيش ضيف بالاسم «${rich.notFound}» في النظام.`}
            {rich.knownGuests.length > 0 && (
              <span className="block font-normal text-slate-600 dark:text-slate-300">
                الضيوف اللي عندهم غسيل لسه مخلصش: {rich.knownGuests.map((c) => c.name).join('، ')}
              </span>
            )}
          </div>
        )}
        {rich.notFound && rich.notFound.startsWith('room-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            الغرفة {rich.notFound.slice(5)} مفيش عليها أي طلب غسيل مسجل.
          </div>
        )}
        {rich.notFound === 'no-name' && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
            أنهِي ضيف؟ قولي الغرفة أو الاسم أو رقم الطلب.
          </div>
        )}

        {rich.section === 'prices' && rich.services.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.services.map((s) => (
                <tr key={s.code} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className="font-bold">{s.nameAr}</span>
                    <span className="text-slate-500 dark:text-slate-400">
                      {' — '}
                      {fmtMoney(s.price)} {rich.baseCurrency}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {rich.section !== 'prices' && rich.orders.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.orders.map((o) => (
                <tr key={o.id} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className="font-bold">{o.orderNumber}</span>
                    <span className="text-slate-500 dark:text-slate-400">
                      {' — '}
                      {o.guestNameAr || 'بلا ضيف مسجل'}
                      {o.roomNumber ? ` — غرفة ${o.roomNumber}` : ' — بلا غرفة'}
                      {' — '}
                      {LAUNDRY_STATUS_LABEL[o.status] || o.status}
                    </span>
                    <span className="block text-slate-600 dark:text-slate-300">
                      {o.itemsSummary} — {fmtMoney(o.totalAmount)} {rich.baseCurrency} ({o.billingLabel}) — التسليم المتوقع {o.expectedLabel}
                      {o.status === 'DELIVERED' && o.deliveredLabel ? ` — اتسلم ${o.deliveredLabel}` : ''}
                    </span>
                    {(o.overdue || o.hasIncident || o.billingMode === 'GUEST_CREDIT') && (
                      <span className="block text-amber-700 dark:text-amber-300">
                        {[
                          o.overdue ? '⚠ متأخر عن موعد التسليم' : null,
                          o.hasIncident ? '⚠ فيه ملاحظة / حادثة' : null,
                          o.billingMode === 'GUEST_CREDIT' ? 'معلّق — بانتظار اعتماد المدير' : null
                        ].filter(Boolean).join('، ')}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {rich.section === 'open' && rich.orders.length === 0 && !rich.notFound && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            مفيش غسيل لسه مخلصش — كل الطلبات يا اتسلمت يا اتلغت.
          </div>
        )}
        {rich.section !== 'prices' && rich.orders.length === 0 && rich.notFound && rich.notFound !== 'no-name' && !rich.notFound.startsWith('room-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            مفيش طلبات غسيل مطابقة.
          </div>
        )}

        {rich.section === 'open' && rich.totalOpen > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            <span className="block font-bold">إجمالي المبلغ: {fmtMoney(rich.totalOpenAmount)} {rich.baseCurrency}</span>
            {rich.totalOverdue > 0 && (
              <span className="block text-amber-700 dark:text-amber-300">⚠ متأخر عن موعده: {rich.totalOverdue}</span>
            )}
            {rich.totalPendingCredit > 0 && (
              <span className="block text-slate-600 dark:text-slate-300">
                منه {fmtMoney(rich.totalPendingCredit)} {rich.baseCurrency} معلّق — رصيد ضيف بانتظار اعتماد المدير، مش مدفوع.
              </span>
            )}
          </div>
        )}
        {rich.notes.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {rich.notes.map((n, i) => (
              <span key={i} className="block">{n}</span>
            ))}
          </div>
        )}
      </div>
      {onNavigate && (
        <button
          onClick={() => { onNavigate('laundry'); onClose(); }}
          className="w-full rounded-lg bg-[#0d2a45] px-3 py-1.5 text-[12px] font-bold text-white hover:bg-[#143a5e]"
        >
          فتح صفحة اللاندري
        </button>
      )}
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط — تغيير مرحلة الطلب يتم من صفحة اللاندري؛ المبلغ المعروض هو إجمالي الطلب كما في الصفحة.
      </div>
    </div>
  );
}

function TourRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: TourRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmtMoney = (n: number) =>
    Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sectionTitle =
    rich.section === 'day'
      ? `جولات يوم ${rich.dateLabel} (${rich.totalTours} جولة — ${rich.totalPax} فرد)`
      : rich.section === 'prices'
        ? `أسعار الرحلات (${rich.tours.length})`
        : rich.section === 'booking' && rich.booking
          ? `حجز الجولة ${rich.booking.bookingNumber} — ${rich.booking.tourNameAr}`
          : rich.tour
            ? `${rich.tour.nameAr} — ${rich.tour.dateLabel} (${rich.tour.pax} فرد)`
            : 'قائمة الجولة';
  const bookingRow = (b: TourBookingRow) => (
    <tr key={b.id} className="border-t border-slate-100 dark:border-slate-700/60">
      <td className="px-2 py-1.5">
        <span className="font-bold">{b.bookingNumber}</span>
        <span className="text-slate-500 dark:text-slate-400">
          {' — '}
          {b.guestNameAr || b.customerName || 'بلا اسم مسجل'}
          {b.roomNumber ? ` — غرفة ${b.roomNumber}` : ''}
          {' — '}
          {TOUR_STATUS_LABEL[b.status] || b.status}
        </span>
        <span className="block text-slate-600 dark:text-slate-300">
          {b.adults} بالغ + {b.children} طفل = {b.pax} فرد
          {b.participants.length > 0 ? ` — المشاركون: ${b.participants.join('، ')}` : ''}
          {' — '}
          {fmtMoney(b.totalAmount)} {rich.baseCurrency} ({b.billingLabel})
        </span>
        {b.creditPending > 0 && (
          <span className="block text-amber-700 dark:text-amber-300">
            معلّق — رصيد ضيف {fmtMoney(b.creditPending)} {rich.baseCurrency} بانتظار اعتماد المدير، مش مدفوع.
          </span>
        )}
      </td>
    </tr>
  );
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {sectionTitle}
        </div>

        {rich.notFound && rich.notFound !== 'no-name' && !rich.notFound.startsWith('TUR-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            {rich.section === 'prices'
              ? `مفيش جولة بالاسم «${rich.notFound}» — دي قائمة الرحلات الحالية.`
              : `مفيش جولة بالاسم «${rich.notFound}» في النظام.`}
            {rich.candidates.length > 0 && (
              <span className="block font-normal text-slate-600 dark:text-slate-300">
                تقصد: {rich.candidates.map((c) => c.name).join('، ')}؟
              </span>
            )}
          </div>
        )}
        {rich.notFound && rich.notFound.startsWith('TUR-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            مفيش حجز جولة بالرقم {rich.notFound} في النظام.
          </div>
        )}
        {rich.notFound === 'no-name' && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
            أنهِي جولة؟ قولي اسمها — مثال: «جولة الأهرامات فيها كام؟».
          </div>
        )}

        {rich.section === 'prices' && rich.tours.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.tours.map((t) => (
                <tr key={t.tourId} className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5">
                    <span className="font-bold">{t.nameAr}</span>
                    <span className="text-slate-500 dark:text-slate-400">
                      {' — '}
                      بالغ {fmtMoney(t.adultPrice)} {rich.baseCurrency} / طفل {fmtMoney(t.childPrice)} {rich.baseCurrency}
                      {' — '}
                      السعة {t.capacity}
                      {t.guideName ? ` — المرشد: ${t.guideName}` : ''}
                      {!t.isActive ? ' — موقوفة' : ''}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {rich.section === 'booking' && rich.booking && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>{bookingRow(rich.booking)}</tbody>
          </table>
        )}

        {(rich.section === 'day' || rich.section === 'named') && rich.tours.length > 0 && (
          <div>
            {rich.tours.map((t) => (
              <div key={`${t.tourId}-${t.date}`} className="border-t border-slate-100 dark:border-slate-700/60">
                <div className="px-2 py-1.5 text-[11px] font-bold text-slate-700 dark:text-slate-200">
                  {t.nameAr} — {t.dateLabel} — {t.pax} فرد في {t.totalBookings} حجز — السعة {t.capacity} — المتبقي {t.remainingSeats} مقعد
                  {t.overbooked ? ' ⚠ فوق السعة!' : ''}
                  {t.guideName ? ` — المرشد: ${t.guideName}` : ''}
                  {t.transportInfo ? ` — المواصلات: ${t.transportInfo}` : ''}
                </div>
                {t.bookings.length > 0 && (
                  <table className="w-full text-[11px] leading-snug">
                    <tbody>{t.bookings.map((b) => bookingRow(b))}</tbody>
                  </table>
                )}
                {t.bookings.length === 0 && (
                  <div className="px-2.5 py-1.5 text-[11px] text-slate-600 dark:text-slate-300">
                    مفيش حجوزات على الجولة دي في اليوم ده.
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        {rich.section === 'day' && rich.tours.length === 0 && !rich.notFound && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            مفيش جولات محجوزة يوم {rich.dateLabel}.
          </div>
        )}
        {rich.section === 'named' && rich.upcomingDates.length > 1 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            مواعيد جاية تانية: {rich.upcomingDates.slice(1).map((d) => `${d.dateLabel} (${d.pax} فرد، ${d.bookings} حجز)`).join('، ')}.
          </div>
        )}
        {rich.notes.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {rich.notes.map((n, i) => (
              <span key={i} className="block">{n}</span>
            ))}
          </div>
        )}
      </div>
      {onNavigate && (
        <button
          onClick={() => { onNavigate('tours'); onClose(); }}
          className="w-full rounded-lg bg-[#0d2a45] px-3 py-1.5 text-[12px] font-bold text-white hover:bg-[#143a5e]"
        >
          فتح صفحة الرحلات
        </button>
      )}
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط — الحجز والإلغاء من صفحة الرحلات؛ المبلغ المعروض هو إجمالي الحجز كما في الصفحة، والدفع يُحصَّل عند الحجز مش يوم الجولة.
      </div>
    </div>
  );
}

function WorkOrderRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: WorkOrderRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmtMoney = (n: number) =>
    Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sectionTitle =
    rich.section === 'open'
      ? `أوامر الشغل المفتوحة (${rich.tickets.length}${rich.totalOpen !== rich.tickets.length ? ` من ${rich.totalOpen}` : ''})${rich.filterLabel ? ` — ${rich.filterLabel}` : ''}`
      : rich.section === 'oldest' && rich.ticket
        ? `أقدم أمر شغل مفتوح — ${rich.ticket.ticketNumber}`
        : rich.section === 'room'
          ? `أوامر الشغل — غرفة ${rich.roomNumber} (${rich.tickets.filter((t) => t.status === 'OPEN' || t.status === 'IN_PROGRESS').length} مفتوحة)`
          : rich.ticket
            ? `تذكرة ${rich.ticket.ticketNumber} — ${rich.ticket.title}`
            : 'أوامر الشغل';
  const ticketRow = (t: WorkOrderRow) => (
    <tr key={t.id} className="border-t border-slate-100 dark:border-slate-700/60">
      <td className="px-2 py-1.5">
        <span className="font-bold">{t.ticketNumber}</span>
        <span className="text-slate-500 dark:text-slate-400">
          {' — '}
          {t.roomNumber ? `غرفة ${t.roomNumber}` : (t.locationText || 'مرافق عامة')}
          {' — '}
          {t.title}
          {' — '}
          {t.statusLabel}
        </span>
        <span className="block text-slate-600 dark:text-slate-300">
          {t.categoryLabel} — أولوية {t.priorityLabel} — {t.ageLabel}
          {t.assignedName ? ` — المكلَّف: ${t.assignedName}` : ' — لم يُكلَّف بها أحد بعد'}
          {t.stopSale ? ' — ⚠ إيقاف بيع' : ''}
          {t.overdue ? ` — متأخرة (كان المفروض ${t.scheduledLabel})` : ''}
          {t.isPreventive ? ' — دورية' : ''}
        </span>
      </td>
    </tr>
  );
  const openTickets = rich.tickets.filter((t) => t.status === 'OPEN' || t.status === 'IN_PROGRESS');
  const historyTickets = rich.tickets.filter((t) => t.status !== 'OPEN' && t.status !== 'IN_PROGRESS');
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
          {sectionTitle}
        </div>

        {rich.section === 'open' && (
          <div className="px-2.5 py-1.5 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            {rich.openCount} مفتوحة • {rich.inProgressCount} قيد التنفيذ • {rich.urgentCount} عاجلة • {rich.stopSaleCount} موقوف بيعها • {rich.overdueCount} متأخرة — بالأقدم أولًا.
          </div>
        )}
        {rich.notFound && rich.notFound !== 'no-room' && !rich.notFound.startsWith('MNT-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            مفيش غرفة بالرقم {rich.notFound} في النظام.
          </div>
        )}
        {rich.notFound && rich.notFound.startsWith('MNT-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            مفيش تذكرة صيانة بالرقم {rich.notFound} في النظام.
          </div>
        )}
        {rich.notFound === 'no-room' && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] text-slate-600 dark:text-slate-300">
            أنهي غرفة؟ قولي رقمها — مثال: «أمر الشغل في الغرفة 101 إيه؟».
          </div>
        )}
        {rich.notFound && rich.notFound.startsWith('BK-') && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] font-bold text-amber-700 dark:text-amber-300">
            الحجز {rich.notFound} مفيهوش غرفة مسجلة — مفيش أوامر شغل عليه.
          </div>
        )}

        {(rich.section === 'oldest' || rich.section === 'ticket') && rich.ticket && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            <div>
              <span className="font-bold">{rich.ticket.ticketNumber}</span>
              {' — '}
              {rich.ticket.roomNumber ? `غرفة ${rich.ticket.roomNumber}` : (rich.ticket.locationText || 'مرافق عامة')}
              {' — '}
              {rich.ticket.title}
            </div>
            <div className="text-slate-600 dark:text-slate-300">
              التصنيف: {rich.ticket.categoryLabel} — الأولوية: {rich.ticket.priorityLabel} — الحالة: {rich.ticket.statusLabel}
              {rich.ticket.isPreventive ? ' — صيانة دورية' : ''}
            </div>
            <div className="text-slate-600 dark:text-slate-300">
              أُبلغت {rich.ticket.createdLabel} ({rich.ticket.ageLabel})
              {rich.ticket.reportedByName ? ` — بلَّغ عنها: ${rich.ticket.reportedByName}` : ''}
              {rich.ticket.assignedName ? ` — المكلَّف بها: ${rich.ticket.assignedName}` : ' — لم يُكلَّف بها أحد بعد'}
            </div>
            {rich.ticket.scheduledDate && (
              <div className="text-slate-600 dark:text-slate-300">
                الموعد المجدول: {rich.ticket.scheduledLabel}{rich.ticket.overdue ? ' — متأخرة' : ''}
              </div>
            )}
            {rich.ticket.stopSale && (
              <div className="text-amber-700 dark:text-amber-300 font-bold">الغرفة موقوف بيعها لحين إتمام الصيانة.</div>
            )}
            {rich.ticket.description && (
              <div className="text-slate-600 dark:text-slate-300">التفاصيل: {rich.ticket.description}</div>
            )}
            <div className="text-slate-600 dark:text-slate-300">
              {rich.ticket.totalCost > 0
                ? `التكلفة المسجلة على التذكرة: ${fmtMoney(rich.ticket.totalCost)} ${rich.baseCurrency} (قطع غيار ${fmtMoney(rich.ticket.partsCost)} + عمالة ${fmtMoney(rich.ticket.laborCost)}).`
                : 'لا توجد تكلفة مسجلة على التذكرة بعد.'}
            </div>
            {rich.ticket.status === 'COMPLETED' && rich.ticket.completedDate && (
              <div className="text-slate-600 dark:text-slate-300">اكتملت {rich.ticket.completedLabel}.</div>
            )}
          </div>
        )}

        {(rich.section === 'open' || rich.section === 'room') && rich.tickets.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {openTickets.map((t) => ticketRow(t))}
              {historyTickets.length > 0 && (
                <tr className="border-t border-slate-100 dark:border-slate-700/60">
                  <td className="px-2 py-1.5 text-slate-500 dark:text-slate-400">
                    السابقة: {historyTickets.map((t) => `${t.ticketNumber} — ${t.title} (${t.statusLabel}${t.completedDate ? `، ${t.completedLabel}` : ''})`).join('، ')}.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
        {(rich.section === 'open' || rich.section === 'room') && rich.tickets.length === 0 && !rich.notFound && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            {rich.section === 'open' ? 'مفيش أوامر شغل مفتوحة.' : `مفيش أوامر شغل على غرفة ${rich.roomNumber}.`}
          </div>
        )}
        {rich.section === 'open' && rich.totalCost > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            التكلفة المسجلة على الطلبات المفتوحة حتى الآن: {fmtMoney(rich.totalCost)} {rich.baseCurrency} (قطع غيار + عمالة كما هي مسجلة على التذاكر).
          </div>
        )}
        {rich.notes.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {rich.notes.map((n, i) => (
              <span key={i} className="block">{n}</span>
            ))}
          </div>
        )}
      </div>
      {onNavigate && (
        <button
          onClick={() => { onNavigate('housekeeping'); onClose(); }}
          className="w-full rounded-lg bg-[#0d2a45] px-3 py-1.5 text-[12px] font-bold text-white hover:bg-[#143a5e]"
        >
          فتح صفحة النظافة والصيانة
        </button>
      )}
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط — تسجيل الصيانة وتغيير حالتها من صفحة النظافة وتجهيز الغرف (تبويب «الصيانة»)؛ التكلفة المعروضة هي المسجلة على التذكرة فقط.
      </div>
    </div>
  );
}

function HrRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: HrRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const sectionTitle =
    rich.section === 'absence_month'
      ? `${rich.sortBy === 'late' ? 'أكثر المتأخرين' : 'أكثر الغائبين'} — ${rich.periodLabel}${rich.departmentFilter ? ` — قسم ${rich.departmentFilter}` : ''}`
      : rich.section === 'performance' && rich.employee
        ? `أداء ${rich.employee.fullName} — ${rich.periodLabel}`
        : rich.section === 'points_month'
          ? `ترتيب النقاط — ${rich.periodLabel}`
          : `الغياب والأداء — ${rich.periodLabel}`;
  const empRow = (r: HrEmployeeRow) => (
    <tr key={r.employeeId} className="border-t border-slate-100 dark:border-slate-700/60">
      <td className="px-2 py-1.5">
        <span className="font-bold">{r.fullName}</span>
        <span className="text-slate-500 dark:text-slate-400">
          {' — '}
          {r.department || '—'}{r.jobTitle ? ` — ${r.jobTitle}` : ''}
        </span>
        <span className="block text-slate-600 dark:text-slate-300">
          حاضر {r.presentDays} • غاب {r.absentDays} • متأخر {r.lateDays} ({r.lateMinutesTotal} دقيقة) • إجازة {r.leaveDays}
          {r.points > 0 ? ` • ${r.points} نقطة` : ''}
        </span>
      </td>
    </tr>
  );
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden bg-slate-50/70 dark:bg-slate-900/40">
        <div className="px-2.5 py-2 text-[12px] font-bold text-slate-800 dark:text-slate-100">
          {sectionTitle}
          {rich.ownOnly && <span className="block text-[11px] font-normal text-slate-500 dark:text-slate-400">أرقامك أنت فقط — أداء وغياب موظف تاني للمدير ومسؤول الموارد البشرية بس.</span>}
        </div>
        {rich.notFound && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            {rich.notFound === 'no-employee'
              ? 'مفيش ملف موظف مربوط بحسابك — ارجع للمدير أو مسؤول الموارد البشرية يربط حسابك بملف موظف.'
              : `مفيش موظف نشط بالاسم «${rich.notFound}».`}
          </div>
        )}
        {rich.candidates.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            فيه أكتر من موظف بنفس الاسم: {rich.candidates.map((c) => `${c.name} (${c.department || '—'})`).join('، ')} — حدّد الاسم الكامل.
          </div>
        )}
        {rich.section === 'performance' && rich.employee && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug space-y-1">
            <div className="text-slate-600 dark:text-slate-300">
              {rich.employee.jobTitle || '—'} — {rich.employee.department || '—'}
            </div>
            <div className="text-slate-600 dark:text-slate-300">
              حاضر {rich.employee.presentDays} • غاب {rich.employee.absentDays} • متأخر {rich.employee.lateDays} (إجمالي {rich.employee.lateMinutesTotal} دقيقة) • إجازة {rich.employee.leaveDays} ({rich.employee.paidLeaveDays} مدفوعة، {rich.employee.unpaidLeaveDays} غير مدفوعة)
            </div>
            {rich.employee.absentDates.length > 0 && (
              <div className="text-slate-600 dark:text-slate-300">
                أيام الغياب: {rich.employee.absentDates.map((d) => d.label).join('، ')}.
              </div>
            )}
            {rich.employee.lateDates.length > 0 && (
              <div className="text-slate-600 dark:text-slate-300">
                أيام التأخير: {rich.employee.lateDates.map((d) => `${d.label} (${d.minutes} دقيقة)`).join('، ')}.
              </div>
            )}
            <div className="text-slate-600 dark:text-slate-300">
              {rich.employee.points > 0
                ? `نقاط النظافة: ${rich.employee.points} نقطة (${rich.employee.roomsCompleted} ${rich.employee.roomsCompleted === 1 ? 'غرفة' : 'غرف'} مكتملة${rich.employee.avgScore !== null ? `، متوسط تقييم التفتيش ${rich.employee.avgScore}` : ''}).`
                : 'مفيش نقاط تدبير منزلي مسجلة الشهر ده (النقاط تُحسب على مهام النظافة فقط).'}
            </div>
          </div>
        )}
        {(rich.section === 'absence_month' || rich.section === 'points_month') && rich.rows.length > 0 && (
          <table className="w-full text-[11px] leading-snug border-t border-slate-100 dark:border-slate-700/60">
            <tbody>
              {rich.rows.map((r) => empRow(r))}
            </tbody>
          </table>
        )}
        {(rich.section === 'absence_month' || rich.section === 'points_month') && rich.rows.length === 0 && !rich.notFound && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            مفيش نقاط مسجلة في الفترة دي.
          </div>
        )}
        {rich.noRecords && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-amber-700 dark:text-amber-300 font-bold">
            مفيش أي تسجيل حضور مسجّل في الفترة دي — الأرقام دي كلها صفر لحد ما يتسجل حضور.
          </div>
        )}
        {rich.notes.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {rich.notes.map((n, i) => (
              <span key={i} className="block">{n}</span>
            ))}
          </div>
        )}
      </div>
      {onNavigate && (
        <button
          onClick={() => { onNavigate('hr'); onClose(); }}
          className="w-full rounded-lg bg-[#0d2a45] px-3 py-1.5 text-[12px] font-bold text-white hover:bg-[#143a5e]"
        >
          فتح صفحة الموارد البشرية
        </button>
      )}
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط — الغياب والأداء من سجلات الحضور ونقاط النظافة الحية؛ لا مرتبات ولا أرقام قومية تظهر هنا أبدًا.
      </div>
    </div>
  );
}

function ShiftReconRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: ShiftReconRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmt = (n: number, cur: string) =>
    `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur}`;
  const sectionTitle =
    rich.section === 'last'
      ? 'مطابقة آخر وردية مقفولة'
      : rich.section === 'variance'
        ? `العجز والزيادة${rich.periodLabel ? ` — ${rich.periodLabel}` : ''}`
        : rich.section === 'open'
          ? 'الورديات اللي لسه متقفلتش'
          : 'مطابقة وردية';
  const shiftRow = (r: ReconShiftRow) => {
    const v = r.variance ?? 0;
    const verdict =
      r.variance === null
        ? 'لسه مفتوحة'
        : v === 0
          ? 'اتقفلت مظبوط'
          : v < 0
            ? `عجز ${fmt(Math.abs(v), rich.baseCurrency)}`
            : `زيادة ${fmt(v, rich.baseCurrency)}`;
    return (
      <div key={r.shiftNumber} className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug space-y-1">
        <div className="text-slate-800 dark:text-slate-100">
          <span className="font-bold">وردية {r.shiftAr} ({r.shiftNumber}) — {r.dateLabel}</span>
          <span className="text-slate-500 dark:text-slate-400"> — {r.statusAr}</span>
        </div>
        <div className="text-slate-600 dark:text-slate-300">
          فتحها {r.openedBy}{r.openedAt ? ` الساعة ${r.openedAt.slice(11, 16)}` : ''}
          {r.closedBy ? `، وقفلها ${r.closedBy}${r.closedAt ? ` الساعة ${r.closedAt.slice(11, 16)}` : ''}` : ''}
          {r.receivedBy ? `، واستلمها ${r.receivedBy}${r.receivedAt ? ` الساعة ${r.receivedAt.slice(11, 16)}` : ''}` : r.status !== 'OPEN' ? '، ولسه ما اتسلمتش' : ''}
        </div>
        {r.variance !== null && (
          <div className={v === 0 ? 'text-slate-600 dark:text-slate-300' : v < 0 ? 'font-bold text-red-600 dark:text-red-400' : 'font-bold text-emerald-600 dark:text-emerald-400'}>
            {verdict} — المتوقع (نقدي) {fmt(r.expected ?? 0, rich.baseCurrency)}، والمعدود {fmt(r.counted ?? 0, rich.baseCurrency)}.
          </div>
        )}
        {r.varianceReason && (
          <div className="text-slate-600 dark:text-slate-300">سبب الفرق: {r.varianceReason}</div>
        )}
        {r.methodRows.length > 0 && (
          <div className="text-slate-600 dark:text-slate-300">
            {r.methodRows.map((m) => (
              <span key={m.key} className="block">
                {m.labelAr}: داخل {fmt(m.in, m.currency || rich.baseCurrency)} — خارج {fmt(m.out, m.currency || rich.baseCurrency)} — صافي {fmt(m.net, m.currency || rich.baseCurrency)} ({m.count} {m.count === 1 ? 'عملية' : 'عمليات'})
              </span>
            ))}
            {r.liveBreakdown && <span className="block text-slate-500 dark:text-slate-400">(التفصيل ده محسوب لحظيًا.)</span>}
          </div>
        )}
        <div className="text-slate-600 dark:text-slate-300">
          {r.opsTotal === 0
            ? 'مفيش عمليات في الظرف.'
            : `العمليات: ${r.opsTotal} (${[
                r.opsApproved > 0 ? `معتمدة ${r.opsApproved}` : '',
                r.opsPending > 0 ? `معلقة ${r.opsPending}` : '',
                r.opsRejected > 0 ? `مرفوضة ${r.opsRejected}` : '',
                r.ledgerUnmatched > 0 ? `غير مطابقة للدفتر ${r.ledgerUnmatched}` : ''
              ]
                .filter(Boolean)
                .join('، ') || 'بدون تفصيل'}).`}
        </div>
      </div>
    );
  };
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden bg-slate-50/70 dark:bg-slate-900/40">
        <div className="px-2.5 py-2 text-[12px] font-bold text-slate-800 dark:text-slate-100">{sectionTitle}</div>
        {rich.notFound && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            مفيش وردية بالرقم «{rich.notFound}» — اتأكد من الرقم (مثال: SH-2026-0003).
          </div>
        )}
        {rich.rows.length === 0 && !rich.notFound && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            {rich.section === 'open'
              ? 'مفيش وردية مفتوحة دلوقتي، وكل الورديات المقفولة اتسلمت.'
              : rich.section === 'variance'
                ? rich.checkedCount === 0
                  ? 'مفيش ورديات مقفولة في الفترة دي.'
                  : `مفيش عجز في الورديات — ${rich.checkedCount} ${rich.checkedCount === 1 ? 'وردية مقفولة' : 'ورديات مقفولة'} كلها اتقفلت مظبوط.`
                : 'مفيش ورديات مقفولة لسه.'}
          </div>
        )}
        {rich.rows.map((r) => shiftRow(r))}
        {rich.section === 'variance' && rich.rows.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            {rich.totalShortage > 0 && <span className="block">إجمالي العجز: {fmt(rich.totalShortage, rich.baseCurrency)}.</span>}
            {rich.totalOverage > 0 && <span className="block">إجمالي الزيادة: {fmt(rich.totalOverage, rich.baseCurrency)}.</span>}
            <span className="block">اتقفلت {rich.checkedCount} {rich.checkedCount === 1 ? 'وردية' : 'ورديات'} في الفترة دي.</span>
          </div>
        )}
        {rich.notes.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {rich.notes.map((n, i) => (
              <span key={i} className="block">{n}</span>
            ))}
          </div>
        )}
      </div>
      {onNavigate && (
        <button
          onClick={() => { onNavigate('shifts'); onClose(); }}
          className="w-full rounded-lg bg-[#0d2a45] px-3 py-1.5 text-[12px] font-bold text-white hover:bg-[#143a5e]"
        >
          فتح صفحة الورديات
        </button>
      )}
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط — المطابقة من أرقام الإغلاق المخزنة في الظرف الرقمي؛ الفتح والإغلاق والاستلام بيتم من صفحة الورديات فقط.
      </div>
    </div>
  );
}

/** Purchasing / cheapest supplier (wave-3 item 16) — read-only live purchasing data. */
function PurchasingRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: PurchasingRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmt = (n: number, cur: string) =>
    `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur}`;
  const fmtQty = (n: number) =>
    Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
  const sectionTitle =
    rich.section === 'cheapest'
      ? `أرخص مورد لـ«${rich.itemName || ''}»`
      : rich.section === 'last_price'
        ? `آخر سعر لـ«${rich.itemName || ''}»`
        : rich.section === 'month'
          ? `مشتريات ${rich.monthLabel || ''}`
          : rich.section === 'open_pos'
            ? 'أوامر الشراء المفتوحة'
            : rich.section === 'supplier'
              ? `المورد «${rich.supplierName || ''}»`
              : 'أمر شراء';
  const poRow = (po: PurchPoRow) => (
    <div key={po.poNumber} className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug space-y-1">
      <div className="text-slate-800 dark:text-slate-100">
        <span className="font-bold">{po.poNumber}</span>
        <span className="text-slate-500 dark:text-slate-400"> — {po.supplierName} — {po.dateLabel} — {po.statusAr}</span>
      </div>
      <div className="text-slate-600 dark:text-slate-300">
        الإجمالي {fmt(po.total, rich.baseCurrency)} — {po.itemsCount} {po.itemsCount === 1 ? 'صنف' : 'أصناف'} — مستلم {fmtQty(po.receivedQty)} من {fmtQty(po.orderedQty)}
      </div>
    </div>
  );
  const invRow = (inv: PurchInvoiceRow) => (
    <div key={inv.invoiceNumber} className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug space-y-1">
      <div className="text-slate-800 dark:text-slate-100">
        <span className="font-bold">{inv.invoiceNumber}</span>
        <span className="text-slate-500 dark:text-slate-400"> — {inv.supplierName} — {inv.dateLabel} — {inv.statusAr}</span>
      </div>
      <div className="text-slate-600 dark:text-slate-300">
        الإجمالي {fmt(inv.total, rich.baseCurrency)} — مدفوع {fmt(inv.paid, rich.baseCurrency)}
      </div>
    </div>
  );
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden bg-slate-50/70 dark:bg-slate-900/40">
        <div className="px-2.5 py-2 text-[12px] font-bold text-slate-800 dark:text-slate-100">{sectionTitle}</div>
        {rich.notFound && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            {rich.notFound}
          </div>
        )}
        {rich.section === 'cheapest' && rich.priceRows.length > 0 && (
          <div>
            {rich.priceRows.map((r, i) => (
              <div key={r.supplierCode} className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug">
                <span className={i === 0 ? 'font-bold text-emerald-600 dark:text-emerald-400' : 'text-slate-800 dark:text-slate-100'}>
                  {i === 0 ? 'الأرخص — ' : ''}{r.supplierName}: {fmt(r.price, rich.baseCurrency)}
                </span>
                <span className="text-slate-500 dark:text-slate-400"> — أمر {r.poNumber} ({r.dateLabel})</span>
              </div>
            ))}
            <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
              المقارنة على أحدث سعر لكل مورد — أوامر المسودة والملغاة مش محسوبة.
            </div>
          </div>
        )}
        {rich.section === 'last_price' && rich.lastPrice && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            <span className="font-bold">{fmt(rich.lastPrice.price, rich.baseCurrency)}</span>
            {' — '}
            {rich.lastPrice.source === 'PO'
              ? `من ${rich.lastPrice.supplierName}، أمر ${rich.lastPrice.poNumber} (${rich.lastPrice.dateLabel})`
              : `من آخر استلام مخزني (${rich.lastPrice.dateLabel}) — المورد مش مسجل على الاستلام`}
          </div>
        )}
        {rich.section === 'month' && (rich.monthInvoices.length > 0 || rich.monthPos.length > 0) && (
          <div>
            <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
              فواتير شراء: {rich.monthInvoiceCount} بإجمالي {fmt(rich.monthInvoiceTotal, rich.baseCurrency)} — مدفوع {fmt(rich.monthPaidTotal, rich.baseCurrency)}.
              <span className="block">أوامر شراء: {rich.monthPoCount} بإجمالي {fmt(rich.monthPoTotal, rich.baseCurrency)}.</span>
            </div>
            {rich.monthInvoices.map(invRow)}
            {rich.monthPos.map(poRow)}
          </div>
        )}
        {rich.section === 'open_pos' && rich.openPos.length > 0 && (
          <div>
            <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
              {rich.openPos.length} {rich.openPos.length === 1 ? 'أمر مفتوح' : 'أوامر مفتوحة'} بإجمالي {fmt(rich.openPos.reduce((s, p) => s + p.total, 0), rich.baseCurrency)}.
            </div>
            {rich.openPos.map(poRow)}
          </div>
        )}
        {rich.section === 'supplier' && rich.supplierTotals && (
          <div>
            <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
              أوامر شراء: {rich.supplierTotals.poCount} بإجمالي {fmt(rich.supplierTotals.poTotal, rich.baseCurrency)} (منها {rich.supplierTotals.openPoCount} مفتوح).
              <span className="block">فواتير شراء: {rich.supplierTotals.invoiceCount} بإجمالي {fmt(rich.supplierTotals.invoiceTotal, rich.baseCurrency)} — مدفوع {fmt(rich.supplierTotals.paidTotal, rich.baseCurrency)}.</span>
            </div>
            {rich.supplierPos.map(poRow)}
            {rich.supplierInvoices.map(invRow)}
          </div>
        )}
        {rich.section === 'po_one' && rich.poOne && (
          <div>
            {poRow(rich.poOne.po)}
            {rich.poOne.lines.map((l) => (
              <div key={l.sku} className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-600 dark:text-slate-300">
                {l.itemName}: {fmtQty(l.quantity)} {l.uom} × {fmt(l.unitCost, rich.baseCurrency)} = {fmt(l.lineTotal, rich.baseCurrency)} (مستلم {fmtQty(l.receivedQty)})
              </div>
            ))}
          </div>
        )}
        {rich.notes.length > 0 && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            {rich.notes.map((n, i) => (
              <span key={i} className="block">{n}</span>
            ))}
          </div>
        )}
      </div>
      {onNavigate && (
        <button
          onClick={() => { onNavigate('inventory'); onClose(); }}
          className="w-full rounded-lg bg-[#0d2a45] px-3 py-1.5 text-[12px] font-bold text-white hover:bg-[#143a5e]"
        >
          فتح صفحة المخزون والمشتريات
        </button>
      )}
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط — الأسعار من أوامر الشراء الحية؛ الطلب أو تغيير السعر بيتم من صفحة المخزون والمشتريات فقط.
      </div>
    </div>
  );
}

/** Dish costing (wave-3 item 17): one dish's breakdown, rankings, uses, or a what-if. */
function DishCostingRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: DishCostingRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmt = (n: number, cur: string) =>
    `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur}`;
  const fmtQty = (n: number) =>
    Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
  const fmtPct = (n: number) =>
    `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
  const sectionTitle =
    rich.section === 'cost'
      ? `تكلفة «${rich.dish?.dishName || ''}»`
      : rich.section === 'most_expensive'
        ? 'أغلى الأطباق تكلفة'
        : rich.section === 'cheapest'
          ? 'أرخص الأطباق تكلفة'
          : rich.section === 'margin'
            ? 'هامش الأطباق'
            : rich.section === 'uses_ingredient'
              ? `الأطباق اللي فيها «${rich.ingredientName || ''}»`
              : `لو «${rich.ingredientName || ''}» ${rich.whatifPercent !== null ? (rich.whatifPercent > 0 ? `زاد ${Math.abs(rich.whatifPercent)}%` : `نقص ${Math.abs(rich.whatifPercent)}%`) : `بقى ${rich.ingredientNewPrice !== null ? fmt(rich.ingredientNewPrice, rich.baseCurrency) : ''} للـ${rich.ingredientUom || ''}`}`;
  // Cost/profit/margin figures render ONLY for manager/accountant-side
  // roles (rich.canSeeProfit); everyone else sees sale prices only —
  // the payload may carry the figures, the panel never shows them.
  const dishRow = (d: { dishName: string; salePrice: number; cost: number; profit: number; margin: number }, i: number) => (
    <div key={`${d.dishName}-${i}`} className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug">
      <span className="font-bold text-slate-800 dark:text-slate-100">{i + 1}. {d.dishName}</span>
      {rich.canSeeProfit ? (
        <span className="text-slate-600 dark:text-slate-300"> — التكلفة {fmt(d.cost, rich.baseCurrency)}، البيع {fmt(d.salePrice, rich.baseCurrency)}، الربح {fmt(d.profit, rich.baseCurrency)} ({fmtPct(d.margin)})</span>
      ) : (
        <span className="text-slate-600 dark:text-slate-300"> — سعر البيع {fmt(d.salePrice, rich.baseCurrency)}</span>
      )}
    </div>
  );
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden bg-slate-50/70 dark:bg-slate-900/40">
        <div className="px-2.5 py-2 text-[12px] font-bold text-slate-800 dark:text-slate-100">{sectionTitle}</div>
        {rich.notFound && (
          <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
            {rich.notFound}
          </div>
        )}
        {rich.section === 'cost' && rich.dish && (
          <div>
            <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
              {rich.dish.itemType === 'RECIPE' && 'وصفة — التكلفة من مكوناتها الحية.'}
              {rich.dish.itemType === 'STOCK' && 'مخزني جاهز — قطعة واحدة لكل بيع.'}
              {rich.dish.itemType === 'NON_STOCK' && 'من غير وصفة — التكلفة سعر الشراء الخارجي المسجل.'}
              {rich.canSeeProfit && (
                <span className="block">الإجمالي {fmt(rich.dish.cost, rich.baseCurrency)} — سعر البيع {fmt(rich.dish.salePrice, rich.baseCurrency)}، الربح {fmt(rich.dish.profit, rich.baseCurrency)} (هامش {fmtPct(rich.dish.margin)}).</span>
              )}
              {!rich.canSeeProfit && (
                <span className="block">سعر البيع {fmt(rich.dish.salePrice, rich.baseCurrency)} — التكلفة والهامش بيظهروا لمدير الفندق / مدير المطعم بس.</span>
              )}
            </div>
            {rich.canSeeProfit && rich.dish.lines.map((l) => (
              <div key={l.sku} className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-600 dark:text-slate-300">
                {l.ingredientName}: {fmtQty(l.quantity)} {l.uom} × {fmt(l.unitCost, rich.baseCurrency)} = {fmt(l.lineCost, rich.baseCurrency)}
              </div>
            ))}
            {rich.canSeeProfit && rich.dish.itemType === 'STOCK' && rich.dish.liveLineTotal !== null && rich.dish.liveLineTotal !== rich.dish.cost && (
              <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                ملحوظة: الحساب الحي من متوسط التكلفة الحالي {fmt(rich.dish.liveLineTotal, rich.baseCurrency)}، والسعر المسجل في القائمة {fmt(rich.dish.cost, rich.baseCurrency)}.
              </div>
            )}
          </div>
        )}
        {(rich.section === 'most_expensive' || rich.section === 'cheapest' || rich.section === 'margin') && rich.ranked.length > 0 && (
          <div>
            {rich.ranked.map((d, i) => dishRow(d, i))}
            {!rich.canSeeProfit && (
              <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                الترتيب حسب التكلفة / الهامش، والتكلفة والهامش بيظهروا لمدير الفندق / مدير المطعم بس.
              </div>
            )}
          </div>
        )}
        {rich.section === 'uses_ingredient' && rich.dishes.length > 0 && (
          <div>
            {rich.dishes.map((u) => (
              <div key={u.dishId} className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
                <span className="font-bold">{u.dishName}</span>
                {rich.canSeeProfit ? (
                  <span className="text-slate-600 dark:text-slate-300"> — {fmtQty(u.quantity)} {u.uom} (تكلفة الخط {fmt(u.lineCost, rich.baseCurrency)}) — تكلفة الطبق {fmt(u.cost, rich.baseCurrency)}، البيع {fmt(u.salePrice, rich.baseCurrency)}</span>
                ) : (
                  <span className="text-slate-600 dark:text-slate-300"> — {fmtQty(u.quantity)} {u.uom} — سعر البيع {fmt(u.salePrice, rich.baseCurrency)}</span>
                )}
              </div>
            ))}
          </div>
        )}
        {rich.section === 'whatif' && rich.whatifRows.length > 0 && (
          <div>
            {rich.whatifRows.map((r) => (
              <div key={r.dishId} className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-700 dark:text-slate-200">
                <span className="font-bold">{r.dishName}</span>
                {rich.canSeeProfit ? (
                  <span className="text-slate-600 dark:text-slate-300"> — التكلفة {fmt(r.oldCost, rich.baseCurrency)} ← {fmt(r.newCost, rich.baseCurrency)}، الهامش {fmtPct(r.oldMargin)} ← {fmtPct(r.newMargin)}</span>
                ) : (
                  <span className="text-slate-600 dark:text-slate-300"> — سعر البيع {fmt(r.salePrice, rich.baseCurrency)}</span>
                )}
              </div>
            ))}
            <div className="px-2.5 py-2 border-t border-slate-100 dark:border-slate-700/60 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
              ده افتراض بس — مفيش حاجة اتغيرت في النظام، ولا سعر ولا وصفة.
            </div>
          </div>
        )}
      </div>
      {onNavigate && (
        <button
          onClick={() => { onNavigate('fb'); onClose(); }}
          className="w-full rounded-lg bg-[#0d2a45] px-3 py-1.5 text-[12px] font-bold text-white hover:bg-[#143a5e]"
        >
          فتح صفحة البوفيه
        </button>
      )}
      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        قراءة فقط — التكلفة من متوسط سعر الشراء الحالي لكل خامة؛ تغيير سعر أو وصفة بيتم من صفحة البوفيه فقط.
      </div>
    </div>
  );
}

/** Month-over-month comparison (wave-3 item 18) — read-only: two months' figures + deltas, or a best/worst ranking. */
function MonthComparisonRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: MonthComparisonRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmt = (n: number) =>
    `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${rich.baseCurrency}`;
  const fmtPct = (n: number) =>
    `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
  const fmtSigned = (n: number) => `${n > 0 ? '+' : ''}${fmt(n)}`;
  const fmtSignedPct = (n: number) => `${n > 0 ? '+' : ''}${fmtPct(n)}`;
  const fmtSignedPoints = (n: number) =>
    `${n > 0 ? '+' : ''}${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const rankValue = (f: MonthComparisonFigures) => {
    switch (rich.metric) {
      case 'occupancy':
        return fmtPct(f.occupancyPct);
      case 'expenses':
        return fmt(f.expense);
      case 'profit':
        return fmt(f.netIncome);
      case 'collections':
        return fmt(f.collections);
      case 'buffet':
        return fmt(f.buffetSales);
      default:
        return fmt(f.revenue);
    }
  };
  const metricLabel =
    rich.metric === 'occupancy'
      ? 'الإشغال'
      : rich.metric === 'expenses'
        ? 'المصروفات'
        : rich.metric === 'profit'
          ? 'صافي الربح'
          : rich.metric === 'collections'
            ? 'التحصيلات'
            : rich.metric === 'buffet'
              ? 'مبيعات البوفيه'
              : 'الإيرادات';
  const sectionTitle =
    rich.section === 'compare'
      ? `مقارنة ${rich.a?.label || ''} مع ${rich.b?.label || ''}`
      : rich.section === 'best'
        ? `أحسن شهر ${rich.rangeLabel || ''} — ${metricLabel}`
        : `أسوأ شهر ${rich.rangeLabel || ''} — ${metricLabel}`;
  const deltaRow = (d: (typeof rich.deltas)[number], i: number) => {
    const bothHaveData = Boolean(rich.a?.hasData && rich.b?.hasData);
    if (d.points) {
      const other = !rich.a?.hasData ? rich.b : rich.a;
      const missing = !rich.a?.hasData ? rich.a : rich.b;
      return (
        <div key={`${d.key}-${i}`} className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-bold">{d.labelAr}</span>
            {bothHaveData && rich.a && rich.b ? (
              <span>
                {rich.a.label} <span className="font-extrabold">{fmtPct(rich.a.occupancyPct)}</span> ({rich.a.roomNights} ليلة) — {rich.b.label}{' '}
                <span className="font-extrabold">{fmtPct(rich.b.occupancyPct)}</span> ({rich.b.roomNights} ليلة) — الفرق{' '}
                <span className="font-extrabold">{fmtSignedPoints(d.delta)} نقطة مئوية</span>
              </span>
            ) : (
              <span>
                {other && <span>{other.label} <span className="font-extrabold">{fmtPct(other.occupancyPct)}</span> ({other.roomNights} ليلة) — </span>}
                {missing && <span className="text-slate-500 dark:text-slate-400">{missing.label}: مفيش بيانات</span>}
              </span>
            )}
          </div>
        </div>
      );
    }
    return (
      <div key={`${d.key}-${i}`} className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="font-bold">{d.labelAr}</span>
          {bothHaveData && rich.a && rich.b ? (
            <span>
              {rich.a.label} <span className="font-extrabold">{fmt(d.a)}</span> — {rich.b.label} <span className="font-extrabold">{fmt(d.b)}</span> — الفرق{' '}
              <span className="font-extrabold">{fmtSigned(d.delta)}</span>{' '}
              {d.pct !== null ? <span>({fmtSignedPct(d.pct)})</span> : d.pctNote ? <span className="text-slate-500 dark:text-slate-400">({d.pctNote})</span> : null}
            </span>
          ) : (
            <span>
              {rich.a?.hasData && <span>{rich.a.label} <span className="font-extrabold">{fmt(d.a)}</span> — </span>}
              {rich.b?.hasData && <span>{rich.b.label} <span className="font-extrabold">{fmt(d.b)}</span> — </span>}
              {!rich.a?.hasData && rich.a && <span className="text-slate-500 dark:text-slate-400">{rich.a.label}: مفيش بيانات</span>}
              {!rich.b?.hasData && rich.b && <span className="text-slate-500 dark:text-slate-400">{rich.b.label}: مفيش بيانات</span>}
            </span>
          )}
        </div>
      </div>
    );
  };
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center gap-1.5 flex-wrap">
          <span>{sectionTitle}</span>
        </div>

        {rich.section === 'compare' && rich.a && rich.b && (
          <div>
            {!rich.a.hasData && !rich.b.hasData && (
              <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] text-slate-500 dark:text-slate-400">
                مفيش بيانات عن {rich.a.label} ولا عن {rich.b.label} — لا قيود ولا إقامات ولا مدفوعات ولا مبيعات بوفيه في الشهرين.
              </div>
            )}
            {!rich.a.hasData && rich.b.hasData && (
              <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] text-slate-500 dark:text-slate-400">
                مفيش بيانات عن {rich.a.label} — لا قيود ولا إقامات ولا مدفوعات ولا مبيعات بوفيه.
              </div>
            )}
            {rich.a.hasData && !rich.b.hasData && (
              <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] text-slate-500 dark:text-slate-400">
                مفيش بيانات عن {rich.b.label} — لا قيود ولا إقامات ولا مدفوعات ولا مبيعات بوفيه.
              </div>
            )}
            {rich.deltas.map((d, i) => deltaRow(d, i))}
          </div>
        )}

        {(rich.section === 'best' || rich.section === 'worst') && (
          <div>
            {rich.ranked.length > 0 ? (
              <div>
                {rich.ranked.map((f, i) => (
                  <div key={f.month} className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px]">
                    <span className="font-bold">{i + 1}. {f.label}</span>
                    <span> — {rankValue(f)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] text-slate-500 dark:text-slate-400">
                مفيش بيانات عن أي شهر {rich.rangeLabel || ''} — لا قيود ولا إقامات ولا مدفوعات ولا مبيعات بوفيه.
              </div>
            )}
          </div>
        )}

        {rich.notes.length > 0 && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[11px] text-slate-500 dark:text-slate-400 space-y-1">
            {rich.notes.map((n, i) => (
              <div key={i}>{n}</div>
            ))}
          </div>
        )}
        {rich.unconvertedCurrencies.length > 0 && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-amber-50 dark:bg-amber-900/20 text-[11px] text-amber-700 dark:text-amber-300">
            حركة بعملة {rich.unconvertedCurrencies.join('، ')} بلا سعر تحويل محفوظ — ما دخلتش في الإجمالي، وما حوّلناش 1:1.
          </div>
        )}
        <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
          قراءة فقط من نفس مصادر صفحة التقارير والأستاذ العام — المساعد ما بينشرش ولا بيعتمد ولا بيحرّك مالًا.
        </div>
        {onNavigate && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800">
            <button
              onClick={() => {
                onNavigate('reports');
                onClose();
              }}
              className="px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
            >
              فتح صفحة التقارير
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function CashFlowForecastRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: CashFlowForecastRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmt = (n: number, currency?: string) =>
    `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency || rich.baseCurrency}`;
  const sectionTitle =
    rich.section === 'collections'
      ? `التحصيلات المتوقعة — ${rich.rangeLabel}`
      : rich.section === 'outflows'
        ? `المصروفات المتوقعة — ${rich.rangeLabel}`
        : rich.section === 'shortage'
          ? `أيام العجز المتوقع — ${rich.rangeLabel}`
          : rich.section === 'channel'
            ? `المستحق من ${rich.channelName || 'القناة'}`
            : rich.section === 'guest'
              ? `المستحق من ${rich.guestName || 'الضيف'}${rich.guestCode ? ` (${rich.guestCode})` : ''}`
              : `توقع التدفق النقدي — ${rich.rangeLabel}`;
  const itemKindLabel = (kind: CashFlowForecastItem['kind']) =>
    kind === 'collection' ? 'تحصيل' : kind === 'expense_template' ? 'مصروف شهري' : kind === 'commission' ? 'عمولة قناة' : 'مستحق لمورد';
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center gap-1.5 flex-wrap">
          <span>{sectionTitle}</span>
          <span className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200 text-[10px]">توقع (تقدير) — مش وعد</span>
        </div>

        {rich.section === 'channel' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1">
            {(rich.channelDueNow ?? 0) + (rich.channelDueLater ?? 0) <= 0.005 ? (
              <div className="text-slate-500 dark:text-slate-400">مفيش مستحق من {rich.channelName || 'القناة'} دلوقتي — كل التسويات المتسجلة واصلة.</div>
            ) : (
              <>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold">الإجمالي المستحق</span>
                  <span className="font-extrabold">{fmt((rich.channelDueNow ?? 0) + (rich.channelDueLater ?? 0))}</span>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold">مستحقة دلوقتي (حجوزات غادرت)</span>
                  <span>{fmt(rich.channelDueNow ?? 0)}</span>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold">لسه (مقيمين / قادمة)</span>
                  <span>{fmt(rich.channelDueLater ?? 0)}</span>
                </div>
                <div className="text-slate-500 dark:text-slate-400">فلوس القنوات مالهاش تاريخ استحقاق ثابت — بتتحصل حسب تسوية القناة.</div>
              </>
            )}
          </div>
        )}

        {rich.section === 'guest' && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1">
            {rich.guestSchedule.length === 0 ? (
              <div className="text-slate-500 dark:text-slate-400">مفيش تحصيلات مجدولة للضيف ده في الفترة دي.</div>
            ) : (
              rich.guestSchedule.map((s, i) => (
                <div key={`${s.date}-${i}`} className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold">{s.label}</span>
                  <span>{fmt(s.amount, s.currency)}</span>
                  <span className="text-slate-500 dark:text-slate-400">حجز {s.bookingNumber}{s.roomNumber ? ` — غرفة ${s.roomNumber}` : ''}</span>
                </div>
              ))
            )}
          </div>
        )}

        {rich.section !== 'channel' && rich.section !== 'guest' && (
          <>
            <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="font-bold">الرصيد الحالي في الخزنة</span>
                <span className="font-extrabold">{fmt(rich.openingBalance)}</span>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="font-bold">متوقع يدخل</span>
                <span>{fmt(rich.totalIn)}</span>
                <span className="font-bold">— متوقع يخرج</span>
                <span>{fmt(rich.totalOut)}</span>
              </div>
            </div>
            {!rich.hasData && (
              <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] text-slate-500 dark:text-slate-400">
                مفيش تحصيلات ولا مصروفات متوقعة في الفترة دي — لا حجوزات قادمة عليها مستحق، ولا قوالب شهرية، ولا ذمم موردين.
              </div>
            )}
            {rich.days.map((d) => (
              <div
                key={d.date}
                className={`px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1 ${d.shortage > 0 ? 'bg-red-50 dark:bg-red-950/30' : ''}`}
              >
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold">{d.label}</span>
                  <span>داخل <span className="font-extrabold">{fmt(d.expectedIn)}</span></span>
                  <span>— خارج <span className="font-extrabold">{fmt(d.expectedOut)}</span></span>
                  <span>— الرصيد المتوقع <span className="font-extrabold">{fmt(d.projected)}</span></span>
                  {d.overdueIn > 0.005 && <span className="text-slate-500 dark:text-slate-400">(منها متأخر: {fmt(d.overdueIn)})</span>}
                  {d.shortage > 0 && <span className="px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-200 text-[10px] font-bold">⚠️ عجز متوقع {fmt(d.shortage)}</span>}
                </div>
                {(rich.section === 'collections' || rich.section === 'outflows' || rich.section === 'forecast') &&
                  d.items.length > 0 && (
                    <div className="text-slate-500 dark:text-slate-400">
                      {d.items.slice(0, 5).map((it, i) => (
                        <span key={`${d.date}-${i}`}>
                          {i > 0 ? '، ' : ''}
                          {itemKindLabel(it.kind)}: {it.label} ({fmt(it.amount, it.currency)}{it.overdue ? ' — متأخر' : ''})
                        </span>
                      ))}
                      {d.items.length > 5 && <span> (+{d.items.length - 5} غيرهم)</span>}
                    </div>
                  )}
              </div>
            ))}
          </>
        )}

        {rich.payrollNote && (
          <div className="px-2 py-1.5 border-t border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 leading-snug text-[12px] text-amber-800 dark:text-amber-200">
            {rich.payrollNote}
          </div>
        )}
        {rich.notes.filter((n) => n !== rich.payrollNote).map((n, i) => (
          <div key={`note-${i}`} className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[11px] text-slate-500 dark:text-slate-400">
            {n}
          </div>
        ))}
        <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
          قراءة فقط من نفس مصادر صفحة الخزنة والتحصيلات — المساعد ما بينشرش ولا بيعتمد ولا بيحرّك مالًا.
        </div>
        {onNavigate && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800">
            <button
              onClick={() => {
                onNavigate('cash');
                onClose();
              }}
              className="px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
            >
              فتح صفحة الخزنة
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function WeeklyDigestRichView({
  rich,
  onNavigate,
  onClose
}: {
  rich: WeeklyDigestRich;
  onNavigate?: (route: RouteKey) => void;
  onClose: () => void;
}) {
  const fmt = (n: number) =>
    `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${rich.baseCurrency}`;
  const fmtPct = (n: number) =>
    `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
  const fmtSigned = (n: number) => `${n > 0 ? '+' : ''}${fmt(n)}`;
  const fmtSignedPct = (n: number) => `${n > 0 ? '+' : ''}${fmtPct(n)}`;
  const fmtSignedPoints = (n: number) =>
    `${n > 0 ? '+' : ''}${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const sevWord = (s: string) => (s === 'high' ? 'خطير' : s === 'medium' ? 'متوسط' : 'بسيط');
  const sevChip = (s: string) =>
    s === 'high'
      ? 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-200 border-red-200 dark:border-red-800'
      : s === 'medium'
        ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 border-amber-200 dark:border-amber-800'
        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700';
  const sectionTitle =
    rich.section === 'compare'
      ? `مقارنة الأسبوع ده (${rich.week.label}) مع الأسبوع اللي فات (${rich.prevWeek?.label || ''})`
      : `ملخص الأسبوع (${rich.week.label})`;
  const figureValue = (f: WeeklyDigestFigures, key: Exclude<WeeklyDigestMetric, 'all'>): string => {
    switch (key) {
      case 'revenue':
        return fmt(f.revenue);
      case 'expenses':
        return fmt(f.expense);
      case 'profit':
        return fmt(f.netIncome);
      case 'occupancy':
        return `${fmtPct(f.occupancyPct)} (${f.roomNights} ${f.roomNights === 1 ? 'ليلة' : 'ليالٍ'})`;
      case 'collections':
        return fmt(f.collections);
      case 'buffet':
        return fmt(f.buffetSales);
      case 'laundry':
        return fmt(f.laundrySales);
      case 'tours':
        return fmt(f.toursSales);
    }
  };
  const allFigureRows: { key: Exclude<WeeklyDigestMetric, 'all'>; label: string }[] = [
    { key: 'revenue', label: 'الإيرادات' },
    { key: 'expenses', label: 'المصروفات' },
    { key: 'profit', label: 'صافي الربح' },
    { key: 'occupancy', label: 'الإشغال' },
    { key: 'collections', label: 'التحصيلات' },
    { key: 'buffet', label: 'مبيعات البوفيه' },
    { key: 'laundry', label: 'الغسيل' },
    { key: 'tours', label: 'الرحلات' }
  ];
  const figureRows = allFigureRows.filter((r) => rich.metric === 'all' || rich.metric === r.key);
  const deltaRow = (d: (typeof rich.deltas)[number], i: number) => {
    const bothHaveData = Boolean(rich.week.hasData && rich.prevWeek?.hasData);
    if (d.points) {
      const other = !rich.week.hasData ? rich.prevWeek : rich.week;
      const missing = !rich.week.hasData ? rich.week : rich.prevWeek;
      return (
        <div key={`${d.key}-${i}`} className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-bold">{d.labelAr}</span>
            {bothHaveData ? (
              <span>
                {rich.week.label} <span className="font-extrabold">{fmtPct(rich.week.occupancyPct)}</span> ({rich.week.roomNights} ليلة) — {rich.prevWeek?.label}{' '}
                <span className="font-extrabold">{fmtPct(rich.prevWeek?.occupancyPct || 0)}</span> ({rich.prevWeek?.roomNights || 0} ليلة) — الفرق{' '}
                <span className="font-extrabold">{fmtSignedPoints(d.delta)} نقطة مئوية</span>
              </span>
            ) : (
              <span>
                {other && <span>{other.label} <span className="font-extrabold">{fmtPct(other.occupancyPct)}</span> ({other.roomNights} ليلة) — </span>}
                {missing && <span className="text-slate-500 dark:text-slate-400">{missing.label}: مفيش بيانات</span>}
              </span>
            )}
          </div>
        </div>
      );
    }
    return (
      <div key={`${d.key}-${i}`} className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] space-y-1">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="font-bold">{d.labelAr}</span>
          {bothHaveData && rich.prevWeek ? (
            <span>
              {rich.week.label} <span className="font-extrabold">{fmt(d.cur)}</span> — {rich.prevWeek.label} <span className="font-extrabold">{fmt(d.prev)}</span> — الفرق{' '}
              <span className="font-extrabold">{fmtSigned(d.delta)}</span>{' '}
              {d.pct !== null ? <span>({fmtSignedPct(d.pct)})</span> : d.pctNote ? <span className="text-slate-500 dark:text-slate-400">({d.pctNote})</span> : null}
            </span>
          ) : (
            <span>
              {rich.week.hasData && <span>{rich.week.label} <span className="font-extrabold">{fmt(d.cur)}</span> — </span>}
              {rich.prevWeek?.hasData && <span>{rich.prevWeek.label} <span className="font-extrabold">{fmt(d.prev)}</span> — </span>}
              {!rich.week.hasData && <span className="text-slate-500 dark:text-slate-400">{rich.week.label}: مفيش بيانات</span>}
              {rich.prevWeek && !rich.prevWeek.hasData && <span className="text-slate-500 dark:text-slate-400">{rich.prevWeek.label}: مفيش بيانات</span>}
            </span>
          )}
        </div>
      </div>
    );
  };
  return (
    <div className="mt-2 space-y-2">
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
        <div className="px-2 py-1.5 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center gap-1.5 flex-wrap">
          <span>{sectionTitle}</span>
        </div>

        {rich.section === 'digest' && (
          <div>
            {!rich.week.hasData && (
              <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] text-slate-500 dark:text-slate-400">
                مفيش بيانات عن أسبوع {rich.week.label} — لا قيود ولا إقامات ولا مدفوعات ولا مبيعات بوفيه ولا غسيل ولا رحلات.
              </div>
            )}
            {rich.week.hasData &&
              figureRows.map((r) => (
                <div key={r.key} className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px]">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold">{r.label}</span>
                    <span className="font-extrabold">{figureValue(rich.week, r.key)}</span>
                    {r.key === 'collections' && (
                      <span className="text-slate-500 dark:text-slate-400">
                        {rich.overdueTotal > 0
                          ? `— المتأخر حتى الآن: ${fmt(rich.overdueTotal)} على ${rich.overdueCount} ${rich.overdueCount === 1 ? 'حجز' : 'حجوزات'}`
                          : '— مفيش متأخرات حتى الآن'}
                      </span>
                    )}
                  </div>
                </div>
              ))}
          </div>
        )}

        {rich.section === 'compare' && rich.prevWeek && (
          <div>
            {!rich.week.hasData && !rich.prevWeek.hasData && (
              <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] text-slate-500 dark:text-slate-400">
                مفيش بيانات عن أسبوع {rich.week.label} ولا عن أسبوع {rich.prevWeek.label} — لا قيود ولا إقامات ولا مدفوعات ولا مبيعات بوفيه ولا غسيل ولا رحلات في الأسبوعين.
              </div>
            )}
            {!rich.week.hasData && rich.prevWeek.hasData && (
              <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] text-slate-500 dark:text-slate-400">
                مفيش بيانات عن أسبوع {rich.week.label} — لا قيود ولا إقامات ولا مدفوعات ولا مبيعات بوفيه ولا غسيل ولا رحلات.
              </div>
            )}
            {rich.week.hasData && !rich.prevWeek.hasData && (
              <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px] text-slate-500 dark:text-slate-400">
                مفيش بيانات عن أسبوع {rich.prevWeek.label} — لا قيود ولا إقامات ولا مدفوعات ولا مبيعات بوفيه ولا غسيل ولا رحلات.
              </div>
            )}
            {rich.deltas.map((d, i) => deltaRow(d, i))}
          </div>
        )}

        {rich.section === 'digest' && rich.week.hasData && (
          <div>
            <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300">
              أبرز ما في الأسبوع
            </div>
            {rich.biggestBooking && (
              <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px]">
                <span className="font-bold">أكبر حجز: </span>
                <span>
                  {rich.biggestBooking.bookingNumber}
                  {rich.biggestBooking.guestName ? ` — الضيف ${rich.biggestBooking.guestName}` : ''}
                  {rich.biggestBooking.roomNumbers.length > 0 ? ` — غرفة ${rich.biggestBooking.roomNumbers.join('، ')}` : ''}
                  {rich.biggestBooking.nights > 0 ? ` — ${rich.biggestBooking.nights} ${rich.biggestBooking.nights === 1 ? 'ليلة' : 'ليالٍ'}` : ''} — إجمالي الغرف{' '}
                  <span className="font-extrabold">{fmt(rich.biggestBooking.total)}</span>
                </span>
              </div>
            )}
            {rich.biggestExpense && rich.biggestExpense.accountName && (
              <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px]">
                <span className="font-bold">أكبر مصروف: </span>
                <span>
                  حساب «{rich.biggestExpense.accountName}» بإجمالي <span className="font-extrabold">{fmt(rich.biggestExpense.accountTotal)}</span>{' '}
                  <span className="text-slate-500 dark:text-slate-400">(الترتيب من غير الرواتب — الرواتب لا تظهر في إجابات المساعد)</span>
                </span>
                {rich.biggestExpense.topLine && (
                  <div className="mt-0.5 text-slate-600 dark:text-slate-300">
                    وأكبر قيد مصروف واحد: {fmt(rich.biggestExpense.topLine.amount)} — «{rich.biggestExpense.topLine.description || rich.biggestExpense.topLine.accountName}» بتاريخ{' '}
                    {rich.biggestExpense.topLine.entryLabel} (القيد {rich.biggestExpense.topLine.entryNumber} — حساب «{rich.biggestExpense.topLine.accountName}»).
                  </div>
                )}
              </div>
            )}
            {rich.vipArrivals.length > 0 && (
              <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px]">
                <span className="font-bold">وصول VIP: </span>
                <span>
                  {rich.vipArrivals.map((v, i) => (
                    <span key={`${v.bookingNumber}-${i}`}>
                      {i > 0 ? '؛ ' : ''}
                      {v.guestName} ({v.vipLevel}) — غرفة {v.roomNumber} — {v.checkInLabel}
                    </span>
                  ))}
                </span>
              </div>
            )}
            <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[12px]">
              <span className="font-bold">
                {rich.alertsTotal === 0 ? 'مفيش تنبيهات تستحق انتباهك — كل حاجة تمام.' : `تنبيهات تستحق انتباهك (${rich.alertsTotal}):`}
              </span>
              {rich.alerts.map((a) => (
                <div key={`${a.rule}-${a.ref}`} className="mt-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className={`px-1.5 py-0.5 rounded-full border text-[10px] font-bold ${sevChip(a.severity)}`}>{sevWord(a.severity)}</span>
                    <span className="font-bold">{a.title}</span>
                  </div>
                  <div className="mt-0.5 text-slate-600 dark:text-slate-300">{a.text}</div>
                  {onNavigate && (
                    <button
                      onClick={() => {
                        onNavigate(a.linkRoute as RouteKey);
                        onClose();
                      }}
                      className="mt-1 px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
                    >
                      فتح {a.linkLabel}
                    </button>
                  )}
                </div>
              ))}
              {rich.alertsTotal > rich.alerts.length && (
                <div className="mt-1 text-[11px] text-slate-400 dark:text-slate-500">و{rich.alertsTotal - rich.alerts.length} تنبيهات أخرى</div>
              )}
            </div>
          </div>
        )}

        {rich.notes.length > 0 && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 leading-snug text-[11px] text-slate-500 dark:text-slate-400 space-y-1">
            {rich.notes.map((n, i) => (
              <div key={i}>{n}</div>
            ))}
          </div>
        )}
        {rich.unconvertedCurrencies.length > 0 && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-amber-50 dark:bg-amber-900/20 text-[11px] text-amber-700 dark:text-amber-300">
            حركة بعملة {rich.unconvertedCurrencies.join('، ')} بلا سعر تحويل محفوظ — ما دخلتش في الإجمالي، وما حوّلناش 1:1.
          </div>
        )}
        <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
          قراءة فقط من نفس مصادر صفحة التقارير والأستاذ العام — المساعد ما بينشرش ولا بيعتمد ولا بيحرّك مالًا.
        </div>
        {onNavigate && (
          <div className="px-2 py-1.5 border-t border-slate-100 dark:border-slate-700/60 bg-white dark:bg-slate-800">
            <button
              onClick={() => {
                onNavigate('reports');
                onClose();
              }}
              className="px-2 py-0.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#143a5e]"
            >
              فتح صفحة التقارير
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export const AssistantPanel: React.FC<AssistantPanelProps> = ({ open, onClose, user, lang, onOpenDraft, onNavigate, currentRoute, initialQuestion }) => {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  // Quick chips collapse (wave 3, item 5): 28 manager chips in a
  // 560px panel crushed the message list to ~25px, so the answers
  // were unreadable. Chips stay open in the empty state; once the
  // user starts chatting they collapse to one line, and the toggle
  // brings them back.
  const [chipsOpen, setChipsOpen] = useState(true);
  const [copiedDraft, setCopiedDraft] = useState<number | null>(null);
  // Voice input (wave 2, item 7, part 2): mic button + explicit consent
  // (Chrome's SpeechRecognition sends audio to Google — the consent
  // popover says so before recognition ever starts).
  const [listening, setListening] = useState(false);
  const [voiceNote, setVoiceNote] = useState<string | null>(null);
  const [showVoiceConsent, setShowVoiceConsent] = useState(false);
  const voiceHandleRef = useRef<{ stop: () => void } | null>(null);
  const initialQuestionSentRef = useRef<number | null>(null);
  const voiceNoteTimerRef = useRef<number | null>(null);
  // Open-chat context (v2): kept here, sent back with every question,
  // cleared with «من الأول». Never persisted — it lives only while the
  // panel is open.
  const [context, setContext] = useState<AssistantContext | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const idRef = useRef(0);
  // Suggested questions come from the SERVER, scoped to this user's
  // role/permissions — the panel never hints at a topic outside it.
  const [chips, setChips] = useState<string[]>([]);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    getSuggestedQuestions()
      .then((r) => { if (alive) setChips(r.questions || []); })
      .catch(() => { if (alive) setChips([]); });
    return () => { alive = false; };
  }, [open, user.id]);
  const [feedbackDone, setFeedbackDone] = useState<Record<number, string>>({});
  const [correctionFor, setCorrectionFor] = useState<number | null>(null);
  const [correctionText, setCorrectionText] = useState('');
  const canCreateBooking = (user.permissions || []).includes('reservations.create');

  // Human summary of the saved context, shown subtly under the header.
  const contextSummary = (ctx: AssistantContext): string => {
    const parts: string[] = [];
    if (ctx.checkIn) {
      const [, m, d] = ctx.checkIn.split('-');
      const months = ['', 'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
      parts.push(`يوم ${Number(d)} ${months[Number(m)] || ''}`.trim());
    }
    if (ctx.guests) parts.push(`جروب ${ctx.guests}`);
    if (ctx.roomNumber) parts.push(`غرفة ${ctx.roomNumber}`);
    return parts.join('، ');
  };

  const copyDraft = async (id: number, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard unavailable (older browsers): select-and-copy fallback.
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
      } catch {
        /* ignore */
      }
      document.body.removeChild(ta);
    }
    setCopiedDraft(id);
    window.setTimeout(() => setCopiedDraft((cur) => (cur === id ? null : cur)), 2000);
  };

  // Close on Esc while open.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Focus the input when the window opens; scroll to the latest message.
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open ]);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, sending, open]);

  const send = async (raw: string) => {
    const question = raw.trim();
    if (!question || sending) return;
    setInput('');
    // Chatting starts → collapse the chips so the answer gets room.
    setChipsOpen(false);
    const userMsg: ChatMessage = { id: ++idRef.current, role: 'user', text: question };
    setMessages((prev) => [...prev, userMsg]);
    setSending(true);
    try {
      // The latest assistant answer, so a correction («لا، الرقم غلط»)
      // is stored with the answer it refers to (wave-3 item 21).
      const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
      const res = await askAssistant(question, context, currentRoute, lastAssistant?.text);
      // Keep the context the server returned (null = no open topic).
      setContext(res.context ?? null);
      const assistantMsg: ChatMessage = {
        id: ++idRef.current,
        role: 'assistant',
        text: res.answer || FAILURE_LINE,
        sources: res.sources || [],
        refused: !!res.refused,
        intent: res.intent,
        question,
        rich: res.rich ?? null
      };
      setMessages((prev) => [...prev, assistantMsg]);
    } catch {
      // Never a stale number, never a crash: one calm failure line.
      setMessages((prev) => [
        ...prev,
        { id: ++idRef.current, role: 'assistant', text: FAILURE_LINE, failed: true }
      ]);
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  };

  // ---- Voice input (wave 2, item 7, part 2) ----

  const showVoiceNote = (text: string) => {
    setVoiceNote(text);
    if (voiceNoteTimerRef.current !== null) window.clearTimeout(voiceNoteTimerRef.current);
    voiceNoteTimerRef.current = window.setTimeout(() => setVoiceNote(null), 6000);
  };

  const voiceErrorText = (code: string): string => {
    if (lang === 'en') {
      if (code === 'not-allowed') return 'Microphone is blocked — allow it in the browser settings and try again.';
      if (code === 'no-speech') return 'Did not hear anything — please try again.';
      return 'Voice recognition is unavailable right now — please type your question.';
    }
    if (code === 'not-allowed') return 'الميكروفون مرفوض — اسمح به من إعدادات المتصفح ثم حاول مجددًا.';
    if (code === 'no-speech') return 'لم أسمع شيئًا — حاول مجددًا.';
    return 'تعذّر التعرّف الصوتي الآن — اكتب سؤالك.';
  };

  const startListening = () => {
    const handle = startVoiceInput({
      lang: lang === 'ar' ? 'ar-EG' : 'en-US',
      onInterim: (t) => setInput(t),
      onFinal: (t) => {
        setInput('');
        void send(t);
      },
      onError: (code) => {
        setListening(false);
        showVoiceNote(voiceErrorText(code));
      },
      onEnd: () => setListening(false)
    });
    if (!handle) {
      showVoiceNote(
        lang === 'ar'
          ? 'التعرّف الصوتي غير متاح في هذا المتصفح — اكتب سؤالك.'
          : 'Voice input is not available in this browser — please type your question.'
      );
      return;
    }
    voiceHandleRef.current = handle;
    setListening(true);
  };

  const handleMicClick = () => {
    if (listening) {
      voiceHandleRef.current?.stop();
      setListening(false);
      return;
    }
    if (!isVoiceInputAvailable()) {
      showVoiceNote(
        lang === 'ar'
          ? 'التعرّف الصوتي غير متاح في هذا المتصفح — اكتب سؤالك.'
          : 'Voice input is not available in this browser — please type your question.'
      );
      return;
    }
    if (getVoiceConsent() !== 'granted') {
      setShowVoiceConsent(true);
      return;
    }
    startListening();
  };

  // Stop recognition when the panel closes mid-listen.
  useEffect(() => {
    if (!open) {
      voiceHandleRef.current?.stop();
      voiceHandleRef.current = null;
      setListening(false);
      setShowVoiceConsent(false);
    }
  }, [open]);

  // Pre-asked question (morning briefing notification): send once.
  useEffect(() => {
    if (!open || !initialQuestion) return;
    if (initialQuestionSentRef.current === initialQuestion.nonce) return;
    initialQuestionSentRef.current = initialQuestion.nonce;
    void send(initialQuestion.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQuestion, open]);

  if (!open) return null;

  return (
    <>
      {/* Click-outside layer: transparent, covers the page, closes on click.
          It does not dim, move or squeeze anything behind it. */}
      <div
        className="fixed inset-0 z-40"
        onClick={onClose}
        aria-hidden="true"
      />
      <section
        role="dialog"
        aria-label={lang === 'ar' ? 'Astro — مساعد كيلاني' : 'Astro — Kelany Assistant'}
        className="fixed z-50 top-[60px] end-3 sm:end-4 w-[min(420px,calc(100vw-1.5rem))] h-[min(560px,calc(100dvh-84px))] flex flex-col rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden"
      >
        {/* Header — fixed */}
        <header className="shrink-0 px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-start gap-2.5 bg-[#0d2a45] text-white">
          <span className="w-9 h-9 rounded-xl bg-amber-400 text-[#0d2a45] flex items-center justify-center shrink-0">
            <MessageCircle className="w-5 h-5" />
          </span>
          <div className="flex-1 min-w-0">
            <h2 className="text-sm font-extrabold leading-tight">Astro — مساعد كيلاني</h2>
            <p className="text-[11px] text-white/70 leading-snug mt-0.5">
              صديقك وشريكك في كيلاني — أسأل عن شغل اليوم، وأجيب من بيانات النظام الحية فقط
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-white/10 text-white/80 shrink-0"
            title={lang === 'ar' ? 'إغلاق' : 'Close'}
            aria-label={lang === 'ar' ? 'إغلاق' : 'Close'}
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        {/* Open-chat context (v2) — what we are talking about, with a
            «من الأول» reset. Shown only while a topic is open. */}
        {context && (context.checkIn || context.guests || context.roomNumber) && (
          <div className="shrink-0 px-3 py-1.5 bg-amber-50 dark:bg-amber-950/40 border-b border-amber-100 dark:border-amber-900 flex items-center gap-2 text-[11px] leading-snug">
            <span className="flex-1 min-w-0 text-amber-800 dark:text-amber-200 truncate">
              نتكلم عن: {contextSummary(context)}
            </span>
            <button
              onClick={() => {
                setContext(null);
                setMessages((prev) => [
                  ...prev,
                  { id: ++idRef.current, role: 'assistant', text: 'تمام، بدأنا من الأول — اسألني عن أي حاجة جديدة.' }
                ]);
              }}
              className="shrink-0 px-2 py-0.5 rounded-full bg-white dark:bg-slate-800 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 font-bold hover:bg-amber-100 dark:hover:bg-amber-950/70"
            >
              من الأول
            </button>
          </div>
        )}

        {/* Message list — the ONLY scrolling part (allowed, like the
            notifications dropdown). */}
        <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-2.5 bg-[#f4f7f6] dark:bg-slate-950/40">
          {messages.length === 0 && (
            <div className="text-center text-xs text-slate-500 dark:text-slate-400 leading-relaxed px-4 pt-6">
              <MessageCircle className="w-8 h-8 mx-auto mb-2 text-amber-500/70" />
              <p className="font-bold text-slate-600 dark:text-slate-300">اسألني عن شغل اليوم</p>
              <p className="mt-1">
                اسأل عن شغل يومك — أجيب من بيانات النظام الحية فقط،
                وإن لم أعرف أقول «لا أعرف» بدل التخمين. والأسئلة السريعة تحت دي على قد دورك.
              </p>
            </div>
          )}
          {messages.map((m) =>
            m.role === 'user' ? (
              <div key={m.id} className="flex justify-end">
                <div className="max-w-[85%] px-3 py-2 rounded-2xl rounded-ee-sm bg-[#0d2a45] text-white text-[13px] leading-relaxed whitespace-pre-wrap break-words">
                  {m.text}
                </div>
              </div>
            ) : (
              <div key={m.id} className="flex justify-start">
                <div
                  className={`max-w-[85%] px-3 py-2 rounded-2xl rounded-es-sm text-[13px] leading-relaxed whitespace-pre-wrap break-words ${
                    m.refused
                      ? 'bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-slate-700 dark:text-slate-200'
                      : m.failed
                        ? 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
                        : 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 shadow-sm'
                  }`}
                >
                  {m.refused && (
                    <div className="text-[11px] font-bold text-amber-700 dark:text-amber-300 mb-1">
                      لا يمكن الإجابة على هذا السؤال — المساعد للقراءة فقط
                    </div>
                  )}
                  <div>{m.text}</div>
                  {m.rich && (m.rich.kind === 'availability' || m.rich.kind === 'group') && (
                    <AvailabilityRichView rich={m.rich} canCreateBooking={canCreateBooking} onOpenDraft={onOpenDraft} onClose={onClose} sending={sending} send={send} copyDraft={copyDraft} copiedDraft={copiedDraft} messageId={m.id} />
                  )}
                  {m.rich && m.rich.kind === 'room_photos' && <RoomPhotosRichView rich={m.rich} />}
                  {m.rich && m.rich.kind === 'briefing' && <BriefingRichView rich={m.rich} />}
                  {m.rich && m.rich.kind === 'collections' && <CollectionsRichView rich={m.rich} />}
                  {m.rich && m.rich.kind === 'alerts' && <AlertsRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'guest_crm' && <GuestCrmRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'housekeeping' && <HousekeepingRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'shifts' && <ShiftsRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'channels' && <ChannelsRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'buffet' && <BuffetRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'whatsapp' && <WhatsAppRichView rich={m.rich} copyDraft={copyDraft} copiedDraft={copiedDraft} messageId={m.id} />}
                  {m.rich && m.rich.kind === 'price' && <PriceRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'money' && <MoneyRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'folio' && <FolioRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'forecast' && <ForecastRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'search' && <SearchRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'ops' && <OpsRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'review_reply' && <ReviewReplyRichView rich={m.rich} copyDraft={copyDraft} copiedDraft={copiedDraft} messageId={m.id} />}
                  {m.rich && m.rich.kind === 'fx' && <FxRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'appr' && <ApprRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'audit' && <AuditRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'corp' && <CorpRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'share' && <ShareRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'doc' && <DocRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'prep' && <PrepRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'birthday' && <BirthdayRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'complaint' && <ComplaintRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'police' && <PoliceRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'laundry' && <LaundryRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'tour' && <TourRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'workorder' && <WorkOrderRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'hr' && <HrRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'shift_recon' && <ShiftReconRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'purchasing' && <PurchasingRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'dish_costing' && <DishCostingRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'month_comparison' && <MonthComparisonRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'cashflow_forecast' && <CashFlowForecastRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'weekly_digest' && <WeeklyDigestRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {m.rich && m.rich.kind === 'system_help' && <SystemHelpRichView rich={m.rich} onNavigate={onNavigate} onClose={onClose} />}
                  {!m.failed && m.sources && m.sources.length > 0 && (
                    <div className="mt-1.5 pt-1.5 border-t border-slate-100 dark:border-slate-700 text-[11px] text-slate-400 dark:text-slate-500 leading-snug">
                      المصدر: {m.sources.join(' • ')}
                    </div>
                  )}
                  {!m.failed && (
                    <div className="mt-1.5 pt-1.5 border-t border-slate-100 dark:border-slate-700">
                      {feedbackDone[m.id] ? (
                        <div className="text-[11px] text-emerald-700 dark:text-emerald-300 font-bold">{feedbackDone[m.id]}</div>
                      ) : (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[11px] text-slate-400">الرد ده:</span>
                          <button
                            className="px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-[11px] font-bold"
                            onClick={async () => {
                              try {
                                const r = await sendAssistantFeedback({ intent: m.intent, verdict: 'CORRECT', question: m.question, answer: m.text });
                                setFeedbackDone((d) => ({ ...d, [m.id]: r.message }));
                              } catch { setFeedbackDone((d) => ({ ...d, [m.id]: 'ما وصلش التقييم — جرّب تاني.' })); }
                            }}
                          >صح ✓</button>
                          <button
                            className="px-2 py-0.5 rounded-full bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-[11px] font-bold"
                            onClick={() => { setCorrectionFor(m.id); setCorrectionText(''); }}
                          >غلط ✗</button>
                          {m.text.includes('اقتراح') && (
                            <span className="flex items-center gap-0.5" title="قيّم الاقتراح">
                              {[1, 2, 3, 4, 5].map((n) => (
                                <button
                                  key={n}
                                  className="text-amber-500 text-[13px] leading-none"
                                  aria-label={`تقييم الاقتراح ${n} من 5`}
                                  onClick={async () => {
                                    try {
                                      const r = await sendAssistantFeedback({ intent: m.intent, verdict: 'SUGGESTION', rating: n, question: m.question, answer: m.text });
                                      setFeedbackDone((d) => ({ ...d, [m.id]: r.message }));
                                    } catch { setFeedbackDone((d) => ({ ...d, [m.id]: 'ما وصلش التقييم — جرّب تاني.' })); }
                                  }}
                                >★</button>
                              ))}
                            </span>
                          )}
                        </div>
                      )}
                      {correctionFor === m.id && !feedbackDone[m.id] && (
                        <div className="mt-1.5 flex gap-1.5">
                          <input
                            value={correctionText}
                            onChange={(e) => setCorrectionText(e.target.value)}
                            maxLength={500}
                            placeholder="الصح إيه؟ (اختياري — مثال: لما أقول الإيراد قصدي إيراد البوفيه)"
                            className="flex-1 min-w-0 px-2 py-1 text-[12px] rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800"
                          />
                          <button
                            className="px-2.5 py-1 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold shrink-0"
                            onClick={async () => {
                              try {
                                const r = await sendAssistantFeedback({ intent: m.intent, verdict: 'WRONG', correctionText, question: m.question, answer: m.text });
                                setFeedbackDone((d) => ({ ...d, [m.id]: r.message }));
                                setCorrectionFor(null);
                              } catch { setFeedbackDone((d) => ({ ...d, [m.id]: 'ما وصلش التصحيح — جرّب تاني.' })); }
                            }}
                          >ابعت التصحيح</button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )
          )}
          {sending && (
            <div className="flex justify-start">
              <div className="px-3 py-2 rounded-2xl rounded-es-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs text-slate-400">
                جارٍ جلب البيانات الحية…
              </div>
            </div>
          )}
        </div>

        {/* Quick chips — collapsible, fixed above the input. Open in
            the empty state; once the user starts chatting they
            collapse to one line (see the chipsOpen state above) so
            the message list — not the chips — owns the panel. */}
        <div className="shrink-0 px-3 pt-2 pb-1 border-t border-slate-100 dark:border-slate-800">
          <button
            onClick={() => setChipsOpen((v) => !v)}
            className="text-[11px] font-bold text-amber-800 dark:text-amber-200 hover:underline"
          >
            {chipsOpen ? '▴ إخفاء الأسئلة السريعة' : '▾ أسئلة سريعة'}
          </button>
          {chipsOpen && (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {chips.map((chip) => (
                <button
                  key={chip}
                  onClick={() => send(chip)}
                  disabled={sending}
                  className="px-2.5 py-1 rounded-full bg-amber-50 dark:bg-amber-950/40 border border-amber-200/70 dark:border-amber-800/60 text-amber-800 dark:text-amber-200 text-[11px] font-bold hover:bg-amber-100 dark:hover:bg-amber-950/70 disabled:opacity-50"
                >
                  {chip}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Voice note — transient hint above the input bar */}
        {voiceNote && (
          <div className="shrink-0 px-3 pt-1.5 text-[11px] leading-snug text-slate-500 dark:text-slate-400">{voiceNote}</div>
        )}

        {/* Voice consent popover — shown once before the mic ever starts:
            Chrome's SpeechRecognition sends audio to Google's service. */}
        {showVoiceConsent && (
          <div className="shrink-0 px-3 pb-1.5">
            <div className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/50 p-2.5 text-[12px] leading-relaxed text-slate-700 dark:text-slate-200">
              <p className="font-bold mb-1">{lang === 'ar' ? 'الإدخال الصوتي' : 'Voice input'}</p>
              <p>
                {lang === 'ar'
                  ? 'التعرّف الصوتي في Chrome يستخدم خدمة Google — صوتك يُرسل إليها لتحويله إلى نص، ولا يُحفظ عندنا. يمكنك التراجع في أي وقت.'
                  : 'Voice recognition in Chrome uses Google’s service — your audio is sent to it for transcription and is not stored by us. You can withdraw consent anytime.'}
              </p>
              <div className="flex gap-2 mt-2">
                <button
                  onClick={() => {
                    setVoiceConsent('granted');
                    setShowVoiceConsent(false);
                    startListening();
                  }}
                  className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 text-[12px] font-bold"
                >
                  {lang === 'ar' ? 'موافق، شغّل الميكروفون' : 'OK, start the microphone'}
                </button>
                <button
                  onClick={() => {
                    setVoiceConsent('denied');
                    setShowVoiceConsent(false);
                    showVoiceNote(lang === 'ar' ? 'تمام — الكتابة متاحة دائمًا.' : 'OK — typing is always available.');
                  }}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 text-[12px] font-bold"
                >
                  {lang === 'ar' ? 'لا، هكتب' : 'No, I’ll type'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Input bar — fixed */}
        <div className="shrink-0 px-3 py-2.5 border-t border-slate-200 dark:border-slate-800 flex items-center gap-2 bg-white dark:bg-slate-900">
          <input
            ref={inputRef}
            type="text"
            value={input}
            maxLength={500}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') send(input);
            }}
            placeholder={lang === 'ar' ? 'اكتب سؤالك عن شغل اليوم…' : 'Ask about today’s work…'}
            className="flex-1 min-w-0 px-3 py-2 text-[13px] rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-amber-400"
          />
          <button
            onClick={handleMicClick}
            disabled={sending}
            className={`shrink-0 w-10 h-10 rounded-xl flex items-center justify-center ${
              listening
                ? 'bg-rose-500 text-white animate-pulse'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
            } disabled:opacity-40`}
            title={lang === 'ar' ? 'إدخال صوتي' : 'Voice input'}
            aria-label={lang === 'ar' ? 'إدخال صوتي' : 'Voice input'}
          >
            <Mic className="w-4 h-4" />
          </button>
          <button
            onClick={() => send(input)}
            disabled={sending || !input.trim()}
            className="shrink-0 w-10 h-10 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 flex items-center justify-center"
            title={lang === 'ar' ? 'إرسال' : 'Send'}
            aria-label={lang === 'ar' ? 'إرسال' : 'Send'}
          >
            <Send className="w-4 h-4" />
          </button>
        </div>
      </section>
    </>
  );
};
