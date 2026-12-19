import React, { useEffect, useState } from 'react';
import { MessageCircle } from 'lucide-react';
import type { HotelProperty, Lang } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { PrintModal } from '../PrintModal';
import {
  tentativeDeadlineLabel,
  whatsAppConfirmationLink,
  type ConfirmationData
} from '../../lib/bookingConfirmation';

/**
 * Print booking confirmation (batch C item 8) — reuses the existing
 * PrintModal infra (Kelany header, print/PDF button, no-print
 * chrome). Shows booking no, guest, rooms, dates, nights, total,
 * paid/due and status; a tentative booking is labelled «قيد
 * الانتظار» with its confirmation deadline, never as confirmed.
 * The WhatsApp button is a wa.me deep link with the same data as a
 * prefilled Arabic message — the receptionist reviews and sends it
 * himself; nothing is sent automatically. Hidden with no phone.
 */
export const BookingConfirmationModal: React.FC<{
  open: boolean;
  lang: Lang;
  data: ConfirmationData | null;
  guestPhone?: string | null;
  property?: HotelProperty | null;
  onClose: () => void;
}> = ({ open, lang, data, guestPhone, property, onClose }) => {
  const ar = lang === 'ar';
  const [fetchedProperty, setFetchedProperty] = useState<HotelProperty | null>(null);

  // Property header (name/address/phone) — fetched once on open when
  // the caller does not already hold it (wizard success screen).
  useEffect(() => {
    if (!open || property || fetchedProperty) return;
    apiFetch<{ property?: HotelProperty }>('/api/settings')
      .then((d) => setFetchedProperty(d.property ?? null))
      .catch(() => {});
  }, [open, property, fetchedProperty]);

  if (!open || !data) return null;
  const waLink = whatsAppConfirmationLink(guestPhone, {
    ...data,
    hotelName: data.hotelName || (property || fetchedProperty)?.name_ar || undefined
  });
  const tentative = data.status === 'TENTATIVE';

  const row = (label: string, value: React.ReactNode, strong = false) => (
    <div className="flex items-center justify-between gap-3 py-1.5 border-b border-slate-100">
      <span className="text-slate-500">{label}</span>
      <span className={strong ? 'font-extrabold text-slate-900' : 'font-bold text-slate-800'}>{value}</span>
    </div>
  );

  return (
    <PrintModal
      open={open}
      onClose={onClose}
      title={ar ? 'تأكيد حجز' : 'Booking Confirmation'}
      lang={lang}
      property={property || fetchedProperty}
    >
      <div dir={ar ? 'rtl' : 'ltr'} className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono font-extrabold text-base">{data.bookingNumber}</span>
          <span className={`px-2.5 py-1 rounded-full text-[11px] font-extrabold ${tentative ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-800'}`}>
            {tentative ? (ar ? 'قيد الانتظار — غير مؤكد بعد' : 'Tentative — not yet confirmed') : (ar ? 'حجز مؤكد' : 'Confirmed booking')}
          </span>
        </div>
        {tentative && data.tentativeDeadlineAt && (
          <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-800 font-bold text-xs">
            {ar
              ? `الغرفة محجوزة مؤقتًا — برجاء تأكيد الحجز قبل ${tentativeDeadlineLabel(data.tentativeDeadlineAt)} وإلا ستُحرَّر الغرفة.`
              : `Room held temporarily — please confirm by ${tentativeDeadlineLabel(data.tentativeDeadlineAt)} or the room will be released.`}
          </div>
        )}
        <div>
          {row(ar ? 'النزيل' : 'Guest', data.guestName || '—', true)}
          {data.roomNumbers.length > 0 && row(ar ? 'الغرفة' : 'Room', data.roomNumbers.join('، '))}
          {row(ar ? 'الوصول' : 'Check-in', data.checkInDate)}
          {row(ar ? 'المغادرة' : 'Check-out', data.checkOutDate)}
          {row(ar ? 'عدد الليالي' : 'Nights', `${data.nights} ${ar ? (data.nights === 1 ? 'ليلة' : 'ليالٍ') : (data.nights === 1 ? 'night' : 'nights')}`)}
          {row(ar ? 'الإجمالي' : 'Total', fmtMoney(data.total, data.currency), true)}
          {data.paid > 0 && row(ar ? 'المدفوع' : 'Paid', fmtMoney(data.paid, data.currency))}
          {row(
            ar ? 'المتبقي' : 'Due',
            data.due > 0 ? fmtMoney(data.due, data.currency) : (ar ? 'مدفوع بالكامل' : 'Paid in full'),
            true
          )}
        </div>
        {waLink && (
          <a
            href={waLink}
            target="_blank"
            rel="noreferrer"
            className="no-print flex items-center justify-center gap-2 w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-sm"
          >
            <MessageCircle className="w-4 h-4" />
            {ar ? 'إرسال التأكيد واتساب للنزيل' : 'Send confirmation via WhatsApp'}
          </a>
        )}
        {waLink && (
          <p className="no-print text-center text-[11px] text-slate-500">
            {ar ? 'هيفتح واتساب والرسالة جاهزة — راجعها واضغط إرسال بنفسك، مفيش إرسال تلقائي.' : 'Opens WhatsApp with the message ready — review it and press send yourself; nothing is sent automatically.'}
          </p>
        )}
      </div>
    </PrintModal>
  );
};
