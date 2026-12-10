import type { Db } from '../db/database.ts';
import { roundMoney } from '../utils/crypto.ts';
import { writeArabicAuditLog } from '../middleware/auth.ts';
import { getBookingFinancialSummary } from './reservationService.ts';
import { broadcastEvent } from '../ws.ts';


/**
 * Auto-archive for buffet/POS room cards (the third leftover audit
 * item). When an APPROVED payment brings a card's remaining to 0, the
 * card closes itself and moves to the archive — no manual archive step.
 *
 * A card is a booking's open ROOM_CHARGE orders. An order archives
 * when it is fully paid by APPROVED, settled (non-gateway-pending)
 * payments linked to that order, OR when the whole folio's balance due
 * is 0 (a generic folio payment settles room + buffet together, so it
 * settles the card even though it is not linked to one order). The
 * whole card is "closed" when no open ROOM_CHARGE order remains for
 * the booking; a new order reopens it implicitly (GET /fb/cards lists
 * any CHECKED_IN booking, archived or not).
 *
 * Called ONLY after a payment is approved/settled — never on a pending
 * payment, and never for refunds/outbound payments. Gateway-pending
 * card payments do not count yet: they archive on gateway settlement.
 * Nothing is deleted; archiving only flips is_archived.
 */
export async function autoArchiveFbCard(
  db: Db,
  propertyId: number,
  bookingId: number,
  user: { id: number; username: string }
): Promise<{ archivedOrderIds: number[]; cardClosed: boolean }> {
  const open = (await db
    .prepare(
      `SELECT id, total_amount FROM pos_orders
       WHERE property_id = ? AND booking_id = ? AND order_type = 'ROOM_CHARGE'
         AND is_archived = false AND payment_status != 'VOIDED' ORDER BY id ASC`
    )
    .all(propertyId, bookingId)) as Array<{ id: number; total_amount: number }>;
  if (open.length === 0) return { archivedOrderIds: [], cardClosed: false };

  const fin = await getBookingFinancialSummary(db, bookingId);
  const folioSettled = roundMoney(Math.max(0, fin.balanceDue)) <= 0.01;

  const archivedOrderIds: number[] = [];
  for (const order of open) {
    const paidRow = (await db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS paid FROM payments
         WHERE pos_order_id = ? AND property_id = ?
           AND status = 'APPROVED' AND direction = 'INBOUND' AND gateway_status != 'PENDING_GATEWAY'`
      )
      .get(order.id, propertyId)) as { paid: number };
    // Guest credit (migration 041): an approved spend on the order
    // settles it exactly like an approved payment.
    const creditRow = (await db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS paid FROM guest_credit_transactions
         WHERE service_type = 'FB' AND service_order_id = ? AND property_id = ? AND type = 'SPEND' AND status = 'APPROVED'`
      )
      .get(order.id, propertyId)) as { paid: number };
    const orderPaid = roundMoney(Number(paidRow.paid || 0) + Number(creditRow.paid || 0)) >= roundMoney(Number(order.total_amount || 0)) - 0.01;
    if (orderPaid || folioSettled) archivedOrderIds.push(order.id);
  }
  if (archivedOrderIds.length === 0) return { archivedOrderIds: [], cardClosed: false };

  const now = new Date().toISOString();
  for (const id of archivedOrderIds) {
    await db.prepare(`UPDATE pos_orders SET is_archived = true, archived_at = ? WHERE id = ?`).run(now, id);
  }
  const stillOpen = (
    (await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM pos_orders
         WHERE property_id = ? AND booking_id = ? AND order_type = 'ROOM_CHARGE'
           AND is_archived = false AND payment_status != 'VOIDED'`
      )
      .get(propertyId, bookingId)) as { cnt: number }
  ).cnt;
  const cardClosed = stillOpen === 0;
  if (cardClosed) {
    const bk = (await db.prepare('SELECT booking_number FROM bookings WHERE id = ?').get(bookingId)) as
      | { booking_number: string }
      | undefined;
    await writeArabicAuditLog(db, {
      propertyId,
      userId: user.id,
      username: user.username,
      action: 'FB_CARD_AUTO_CLOSED',
      entityType: 'BOOKING',
      entityId: bookingId,
      entityLabel: bk?.booking_number || '',
      messageAr: `تم إغلاق كارت البوفيه للحجز ${bk?.booking_number || ''} تلقائياً بعد اكتمال السداد ونقله إلى الأرشيف`,
      after: { archivedOrderIds, bookingId }
    });
    broadcastEvent(propertyId, 'FB_CARD_CLOSED', { bookingId, closedOrders: archivedOrderIds.length, auto: true });
  }
  return { archivedOrderIds, cardClosed };
}
