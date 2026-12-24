/**
 * Training mode (وضع التدريب) — pure fake-dataset state machine.
 *
 * ISOLATION CONTRACT: this module has no database access at all. The
 * whole fake hotel (rooms, guests, bookings, employees, menu, fake
 * cashbox, fake ledger) is one JSON object stored in the single
 * `training_workspaces.state_json` column. Training operations mutate
 * only that object, so they cannot touch real bookings, payments,
 * cash_boxes/containers, journal_entries (GL), employees, advances or
 * attendance — and real reports never read this table.
 */

export interface TrainingRoom { id: number; number: string; typeAr: string; price: number; status: 'AVAILABLE' | 'RESERVED' | 'OCCUPIED' | 'DIRTY' }
export interface TrainingBooking {
  id: number; code: string; guestName: string; roomId: number;
  checkIn: string; checkOut: string; nights: number;
  roomTotal: number; buffetTotal: number; paid: number;
  status: 'CONFIRMED' | 'CHECKED_IN' | 'CHECKED_OUT' | 'CANCELLED';
}
export interface TrainingEmployee { id: number; name: string; roleAr: string; salary: number; advances: number }
export interface TrainingMenuItem { id: number; nameAr: string; price: number }
export interface TrainingLedgerLine { id: number; labelAr: string; debit: number; credit: number; at: string }
export interface TrainingState {
  version: 1;
  rooms: TrainingRoom[];
  bookings: TrainingBooking[];
  employees: TrainingEmployee[];
  menu: TrainingMenuItem[];
  cashbox: { nameAr: string; balance: number };
  ledger: TrainingLedgerLine[];
  log: string[];
  nextBookingId: number;
  nextLedgerId: number;
}

export class TrainingError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

function isoPlusDays(days: number): string {
  const d = new Date(); d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}
const money = (n: number) => Math.round(n * 100) / 100;

/** Fresh fake hotel. Every name is clearly marked «تدريب». */
export function seedTrainingState(): TrainingState {
  const rooms: TrainingRoom[] = [
    { id: 1, number: 'T-101', typeAr: 'دبل (تدريب)', price: 800, status: 'OCCUPIED' },
    { id: 2, number: 'T-102', typeAr: 'دبل (تدريب)', price: 800, status: 'RESERVED' },
    { id: 3, number: 'T-103', typeAr: 'تريبل (تدريب)', price: 1100, status: 'AVAILABLE' },
    { id: 4, number: 'T-104', typeAr: 'سنجل (تدريب)', price: 550, status: 'AVAILABLE' },
    { id: 5, number: 'T-201', typeAr: 'جناح (تدريب)', price: 1800, status: 'AVAILABLE' },
    { id: 6, number: 'T-202', typeAr: 'دبل (تدريب)', price: 800, status: 'DIRTY' }
  ];
  const bookings: TrainingBooking[] = [
    { id: 1, code: 'TRN-0001', guestName: 'نزيل تدريب — أحمد الوهمي', roomId: 1, checkIn: isoPlusDays(-1), checkOut: isoPlusDays(1), nights: 2, roomTotal: 1600, buffetTotal: 0, paid: 800, status: 'CHECKED_IN' },
    { id: 2, code: 'TRN-0002', guestName: 'نزيلة تدريب — سارة الوهمية', roomId: 2, checkIn: isoPlusDays(0), checkOut: isoPlusDays(3), nights: 3, roomTotal: 2400, buffetTotal: 0, paid: 0, status: 'CONFIRMED' }
  ];
  return {
    version: 1,
    rooms,
    bookings,
    employees: [
      { id: 1, name: 'موظف تدريب — خالد الوهمي', roleAr: 'استقبال', salary: 4000, advances: 0 },
      { id: 2, name: 'موظفة تدريب — منى الوهمية', roleAr: 'نظافة', salary: 3000, advances: 0 },
      { id: 3, name: 'موظف تدريب — عمر الوهمي', roleAr: 'بوفيه', salary: 3500, advances: 0 }
    ],
    menu: [
      { id: 1, nameAr: 'فطار (تدريب)', price: 120 },
      { id: 2, nameAr: 'قهوة (تدريب)', price: 40 },
      { id: 3, nameAr: 'عصير (تدريب)', price: 60 },
      { id: 4, nameAr: 'ساندويتش (تدريب)', price: 90 }
    ],
    cashbox: { nameAr: 'خزنة التدريب الوهمية', balance: 5000 },
    ledger: [{ id: 1, labelAr: 'رصيد افتتاحي وهمي لخزنة التدريب', debit: 5000, credit: 5000, at: new Date().toISOString() }],
    log: ['تم تجهيز بيانات التدريب الوهمية'],
    nextBookingId: 3,
    nextLedgerId: 2
  };
}

export function bookingTotal(b: TrainingBooking): number { return money(b.roomTotal + b.buffetTotal); }
export function bookingDue(b: TrainingBooking): number { return money(bookingTotal(b) - b.paid); }

function syncRoomStatus(state: TrainingState, roomId: number): void {
  const room = state.rooms.find((r) => r.id === roomId);
  if (!room) return;
  const active = state.bookings.find((b) => b.roomId === roomId && (b.status === 'CONFIRMED' || b.status === 'CHECKED_IN'));
  if (active) room.status = active.status === 'CHECKED_IN' ? 'OCCUPIED' : 'RESERVED';
  else if (room.status === 'OCCUPIED' || room.status === 'RESERVED') room.status = 'DIRTY';
}

function ledger(state: TrainingState, labelAr: string, amount: number): void {
  state.ledger.push({ id: state.nextLedgerId++, labelAr, debit: money(amount), credit: money(amount), at: new Date().toISOString() });
}
function findBooking(state: TrainingState, id: unknown): TrainingBooking {
  const b = state.bookings.find((x) => x.id === Number(id));
  if (!b) throw new TrainingError('الحجز التدريبي مش موجود — حدّث الصفحة وحاول تاني', 404);
  return b;
}
function positiveAmount(v: unknown, label: string): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new TrainingError(`${label} لازم يكون مبلغ أكبر من صفر`);
  // QA 2026-12-24: 0.001 rounded to 0.00 and "succeeded" as a
  // zero-value payment/advance with a ledger line.
  const rounded = money(n);
  if (rounded <= 0) throw new TrainingError(`${label} لازم يكون قرش واحد على الأقل`);
  return rounded;
}

/** Bounded fake log (QA 2026-12-24: state_json grew forever). */
function pushLog(state: TrainingState, msg: string): void {
  state.log.unshift(msg);
  if (state.log.length > 100) state.log.length = 100;
}

export type TrainingOp =
  | { op: 'book'; guestName?: string; roomId?: number; nights?: number }
  | { op: 'pay'; bookingId?: number; amount?: number }
  | { op: 'checkin'; bookingId?: number }
  | { op: 'checkout'; bookingId?: number }
  | { op: 'buffet'; bookingId?: number; itemId?: number; qty?: number }
  | { op: 'advance'; employeeId?: number; amount?: number }
  | { op: 'clean'; roomId?: number };

/** Applies one training operation to the fake state (mutates + returns a message). */
export function applyTrainingOp(state: TrainingState, input: TrainingOp): string {
  switch (input.op) {
    case 'book': {
      const room = state.rooms.find((r) => r.id === Number(input.roomId));
      if (!room) throw new TrainingError('الغرفة التدريبية مش موجودة', 404);
      if (room.status !== 'AVAILABLE') throw new TrainingError(`غرفة ${room.number} مش متاحة دلوقتي في التدريب — اختر غرفة متاحة`);
      const nights = Math.trunc(Number(input.nights) || 0);
      if (nights < 1 || nights > 30) throw new TrainingError('عدد الليالي لازم يكون من 1 إلى 30');
      const guestName = String(input.guestName || '').trim();
      if (!guestName) throw new TrainingError('اكتب اسم النزيل الوهمي');
      if (guestName.length > 120) throw new TrainingError('اسم النزيل الوهمي طويل جدًا — 120 حرف كحد أقصى');
      const id = state.nextBookingId++;
      const b: TrainingBooking = {
        id, code: `TRN-${String(id).padStart(4, '0')}`,
        guestName: guestName.includes('تدريب') ? guestName : `نزيل تدريب — ${guestName}`,
        roomId: room.id, checkIn: isoPlusDays(0), checkOut: isoPlusDays(nights), nights,
        roomTotal: money(room.price * nights), buffetTotal: 0, paid: 0, status: 'CONFIRMED'
      };
      state.bookings.push(b); syncRoomStatus(state, room.id);
      const msg = `اتعمل حجز تدريبي ${b.code} لغرفة ${room.number} — الإجمالي الوهمي ${bookingTotal(b)}`;
      pushLog(state, msg); return msg;
    }
    case 'pay': {
      const b = findBooking(state, input.bookingId);
      if (b.status === 'CHECKED_OUT' || b.status === 'CANCELLED') throw new TrainingError('الحجز ده خلص في التدريب — مفيش تحصيل عليه');
      const amount = positiveAmount(input.amount, 'مبلغ التحصيل');
      const due = bookingDue(b);
      if (due <= 0) throw new TrainingError('الحجز التدريبي ده متسدد بالكامل — مفيش باقي');
      if (amount > due) throw new TrainingError(`المبلغ أكبر من الباقي الوهمي (${due}) — حصّل الباقي بس`);
      b.paid = money(b.paid + amount);
      state.cashbox.balance = money(state.cashbox.balance + amount);
      ledger(state, `تحصيل تدريبي من ${b.code}`, amount);
      const msg = `اتحصّل ${amount} وهمي لحجز ${b.code} — الباقي ${bookingDue(b)} (خزنة التدريب بقت ${state.cashbox.balance})`;
      pushLog(state, msg); return msg;
    }
    case 'checkin': {
      const b = findBooking(state, input.bookingId);
      if (b.status !== 'CONFIRMED') throw new TrainingError('تسجيل الدخول في التدريب للحجوزات المؤكدة بس');
      b.status = 'CHECKED_IN'; syncRoomStatus(state, b.roomId);
      const msg = `اتسجل دخول ${b.guestName} في التدريب (حجز ${b.code})`;
      pushLog(state, msg); return msg;
    }
    case 'checkout': {
      const b = findBooking(state, input.bookingId);
      if (b.status !== 'CHECKED_IN') throw new TrainingError('تسجيل الخروج في التدريب للنزيل المقيم بس');
      const due = bookingDue(b);
      if (due > 0) throw new TrainingError(`لسه على النزيل الوهمي باقي ${due} — حصّله الأول قبل تسجيل الخروج (ده الدرس!)`);
      b.status = 'CHECKED_OUT'; syncRoomStatus(state, b.roomId);
      const msg = `اتسجل خروج حجز ${b.code} في التدريب — الغرفة بقت محتاجة نظافة`;
      pushLog(state, msg); return msg;
    }
    case 'buffet': {
      const b = findBooking(state, input.bookingId);
      if (b.status !== 'CHECKED_IN') throw new TrainingError('طلب البوفيه في التدريب للنزيل المقيم بس (سجّل دخوله الأول)');
      const item = state.menu.find((m) => m.id === Number(input.itemId));
      if (!item) throw new TrainingError('صنف البوفيه التدريبي مش موجود', 404);
      const qty = Math.trunc(Number(input.qty) || 0);
      if (qty < 1 || qty > 20) throw new TrainingError('الكمية لازم تكون من 1 إلى 20');
      const total = money(item.price * qty);
      b.buffetTotal = money(b.buffetTotal + total);
      ledger(state, `بوفيه تدريبي على ${b.code}: ${item.nameAr} × ${qty}`, total);
      const msg = `اتضاف ${item.nameAr} × ${qty} = ${total} وهمي على حجز ${b.code} — الباقي بقى ${bookingDue(b)}`;
      pushLog(state, msg); return msg;
    }
    case 'advance': {
      const emp = state.employees.find((e) => e.id === Number(input.employeeId));
      if (!emp) throw new TrainingError('الموظف التدريبي مش موجود', 404);
      const amount = positiveAmount(input.amount, 'مبلغ السلفة');
      const cap = money(emp.salary / 2 - emp.advances);
      if (amount > cap) throw new TrainingError(`السلفة الوهمية أكبر من الحد المتاح (${Math.max(cap, 0)}) — الحد نصف المرتب الوهمي`);
      if (amount > state.cashbox.balance) throw new TrainingError('خزنة التدريب الوهمية مفيهاش المبلغ ده');
      emp.advances = money(emp.advances + amount);
      state.cashbox.balance = money(state.cashbox.balance - amount);
      ledger(state, `سلفة تدريبية لـ ${emp.name}`, amount);
      const msg = `اتصرفت سلفة وهمية ${amount} لـ ${emp.name} — خزنة التدريب بقت ${state.cashbox.balance}`;
      pushLog(state, msg); return msg;
    }
    case 'clean': {
      const room = state.rooms.find((r) => r.id === Number(input.roomId));
      if (!room) throw new TrainingError('الغرفة التدريبية مش موجودة', 404);
      if (room.status !== 'DIRTY') throw new TrainingError('الغرفة دي مش محتاجة نظافة في التدريب');
      room.status = 'AVAILABLE';
      const msg = `غرفة ${room.number} اتنضفت وبقت متاحة في التدريب`;
      pushLog(state, msg); return msg;
    }
    default:
      throw new TrainingError('عملية تدريب مش معروفة');
  }
}

/** Manager = hotel/system manager role, or whoever manages users. */
export function canManageTraining(user: { roleCode: string; permissions: string[] }): boolean {
  return user.roleCode === 'SYSTEM_ADMIN' || user.roleCode === 'HOTEL_MANAGER' || user.permissions.includes('users.manage');
}
