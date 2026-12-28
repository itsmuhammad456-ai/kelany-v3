import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import {
  getChannelByCode,
  getChannelById,
  getChannelOutstanding,
  stayChannelMoney,
  type ChannelRow
} from './channelService.ts';
import { getBaseCurrency, sumInBaseCurrency } from './fxService.ts';
import { MONTH_NAMES_AR, formatDateAr } from './availabilityAssistantService.ts';
import { formatDateISO, roundMoney } from '../utils/crypto.ts';

/** First day of the month after `month` (YYYY-MM) — for dialect-neutral month ranges. */
function nextMonthStart(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
}


/**
 * Channels for the Kelany assistant (read-only).
 *
 * «Booking.com عليه كام الشهر ده؟» / «عمولة Booking.com كام؟» /
 * «تسوية Airbnb إيه؟» / «القناة دي متحصلة ولا لسه؟» — one answer
 * from the SAME sources the Channels page uses, never a parallel
 * definition that could drift:
 * - Monthly Booking.com statement: the exact stay query
 *   `generateMonthlySettlement` rebuilds from (checked-out,
 *   CHANNEL_COLLECTED, non-extension stays whose check-out falls in
 *   the month) + `stayChannelMoney` per stay (gross → commission →
 *   net) + `channel_settlement_lines.received` per stay. The
 *   assistant NEVER calls generateMonthlySettlement /
 *   generatePerReservationSettlement / recordPayout — generating a
 *   settlement or recording a payout WRITES; the assistant only
 *   reads. When a stored monthly settlement exists, its totals are
 *   shown beside the recomputed ones and a mismatch is flagged
 *   («التسوية المسجلة قديمة») instead of being silently absorbed.
 * - Airbnb: per-reservation settlements (`channel_settlements`
 *   with stay_id set) + checked-out Airbnb stays with no settlement
 *   yet, computed the same way.
 * - Collection status: `getChannelOutstanding` (the hard rule —
 *   nothing is «محصَّل» until the money actually arrived) + the
 *   per-stay received amounts from the settlement lines.
 * - Commission: the rate from the `channels` row (the settings
 *   value, editable in the Channels page) + the month's commission
 *   from the same stay money + the all-time commission from the
 *   settlement totals. Commission is an EXPENSE (GL 5205) — it is
 *   never silently deducted from the receivable.
 *
 * The hard rules (MEMORY.md, channel money):
 * - A Booking.com booking NEVER shows the guest as owing — the
 *   receivable is from the CHANNEL, never guest debt.
 * - Airbnb settles PER RESERVATION, Booking.com settles MONTHLY.
 * - Collection mode is PER BOOKING (CHANNEL_COLLECTED vs
 *   PROPERTY_COLLECTED); extension nights outside the channel are
 *   DIRECT and never enter a channel settlement
 *   (extension_of_stay_id IS NULL).
 * - No booking is «متحصلة» until money actually arrived.
 *
 * Permissions mirror the Channels page + the collections pattern:
 * - Gate: `reservations.view` (the Channels page gate) OR
 *   `accounting.view` (the accountant settles payouts but has no
 *   reservations.view). Without either the answer is refused.
 * - See-all: `approvals.view`. Without it the answer is scoped to
 *   bookings the user created (`bookings.created_by = me`) — the
 *   same own-only rule as the collections answer. A scoped user
 *   with no channel bookings of her own gets a calm empty answer,
 *   not a refusal. Totals are always computed over the in-scope
 *   stays only, so headline and detail can never disagree.
 * - Salaries are NEVER shown in any answer.
 *
 * The assistant executes nothing: generating settlements, recording
 * payouts and writing off variances stay in the Channels page.
 */

const MONTHLY_CHANNEL_CODE = 'BOOKING_COM';
const PER_RESERVATION_CHANNEL_CODE = 'AIRBNB';

const SETTLEMENT_STATUS_AR: Record<string, string> = {
  DRAFT: 'مسودة',
  ISSUED: 'صادرة',
  PARTIALLY_RECEIVED: 'وصل جزئيًا',
  SETTLED: 'تمت التسوية ✓',
  VARIANCE_OPEN: 'فيه فرق مفتوح ⚠'
};

const LINE_STATUS_AR: Record<string, string> = {
  EXPECTED: 'متوقع — لم يصل بعد',
  PARTIAL: 'وصل جزئيًا',
  RECEIVED: 'تم التحصيل ✓',
  VARIANCE: 'فيه فرق ⚠'
};

export interface ChannelStayItem {
  stayId: number;
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  checkIn: string;
  checkOut: string;
  gross: number;
  commissionRate: number;
  commission: number;
  net: number;
  received: number;
  remaining: number;
  status: 'EXPECTED' | 'PARTIAL' | 'RECEIVED' | 'VARIANCE';
  statusAr: string;
  currency: string;
  hasSettlement: boolean;
}

export interface ChannelCommissionRow {
  code: string;
  nameAr: string;
  rate: number;
  settlementMode: string;
  monthGross: number;
  monthCommission: number;
  monthNet: number;
  monthReceived: number;
  monthRemaining: number;
  allTimeCommission: number;
}

export interface StoredSettlementInfo {
  id: number;
  status: string;
  statusAr: string;
  netExpected: number;
  receivedTotal: number;
  variance: number;
  /** True when the stored totals differ from the recomputed ones. */
  storedStale: boolean;
}

export interface BookingChannelInfo {
  bookingNumber: string;
  channelNameAr: string;
  currency: string;
  collected: boolean;
  outstanding: number;
  gross: number;
  commission: number;
  net: number;
  received: number;
  payouts: Array<{ reference: string; receivedDate: string; amount: number; currency: string }>;
}

export interface ChannelsRich {
  kind: 'channels';
  section: 'monthly' | 'commission' | 'airbnb' | 'collection';
  periodMonth: string;
  periodLabel: string;
  channelCode: string | null;
  channelNameAr: string | null;
  baseCurrency: string;
  /** True when the answer is scoped to the user's own bookings. */
  ownOnly: boolean;
  summary: {
    gross: number;
    commission: number;
    net: number;
    received: number;
    remaining: number;
    staysCount: number;
    settledCount: number;
    openCount: number;
    commissionRate: number | null;
  };
  stays: ChannelStayItem[];
  /** Total rows before the cap. */
  staysTotal: number;
  settlement: StoredSettlementInfo | null;
  channels: ChannelCommissionRow[];
  booking: BookingChannelInfo | null;
  unconvertedCurrencies: string[];
}

const MAX_ITEMS = 10;

/** The Channels page gate + the accountant (settles payouts). */
export function canSeeChannels(user: AuthUser): boolean {
  // QA28 roles: channel money (settlements/commission/receivable) is
  // finance, same gate as GET /channels/summary — reservations.view
  // (reception) must not reach it through the assistant either.
  return ['accounting.view', 'cash.view', 'owner_reports.view', 'approvals.decide']
    .some((p) => user.permissions.includes(p));
}

/** Manager / accountant sees all; a receptionist sees only bookings she created. */
export function channelsSeeAll(user: AuthUser): boolean {
  return user.permissions.includes('approvals.view');
}

/* ------------------------- month + channel parsing ------------------------- */

const AR_MONTHS: Record<string, number> = {
  يناير: 1,
  فبراير: 2,
  مارس: 3,
  ابريل: 4,
  أبريل: 4,
  مايو: 5,
  يونيو: 6,
  يوليو: 7,
  اغسطس: 8,
  أغسطس: 8,
  سبتمبر: 9,
  اكتوبر: 10,
  أكتوبر: 10,
  نوفمبر: 11,
  ديسمبر: 12
};

export function monthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return `${MONTH_NAMES_AR[m]} ${y}`;
}

function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * The month a question means: current month by default; «الشهر اللي
 * فات» = previous month; an Arabic month name (with an optional year)
 * or YYYY-MM / «شهر 11» = that month. A named month later than the
 * current month with no year given means the same month LAST year
 * (settlements are always about the past).
 */
export function parseChannelMonth(rawQuestion: string, todayISO: string): string {
  const q = rawQuestion;
  const current = todayISO.slice(0, 7);
  const [cy, cm] = current.split('-').map(Number);
  if (/الشهر اللي فات|الشهر الماضي|الشهر الفائت|الشهر اللى فات/.test(q)) return shiftMonth(current, -1);
  const iso = q.match(/(\d{4})-(\d{1,2})/);
  if (iso) return `${iso[1]}-${String(Number(iso[2])).padStart(2, '0')}`;
  const yearMatch = q.match(/(20\d{2})/);
  for (const [name, num] of Object.entries(AR_MONTHS)) {
    if (q.includes(name)) {
      const year = yearMatch ? Number(yearMatch[1]) : num > cm ? cy - 1 : cy;
      return `${year}-${String(num).padStart(2, '0')}`;
    }
  }
  const monthNum = q.match(/شهر\s*(\d{1,2})/);
  if (monthNum) {
    const num = Number(monthNum[1]);
    if (num >= 1 && num <= 12) {
      const year = yearMatch ? Number(yearMatch[1]) : num > cm ? cy - 1 : cy;
      return `${year}-${String(num).padStart(2, '0')}`;
    }
  }
  return current;
}

/** BOOKING_COM / AIRBNB from the question's words, null when unnamed. */
export function parseChannelCode(rawQuestion: string): 'BOOKING_COM' | 'AIRBNB' | null {
  const q = rawQuestion;
  if (/اير بي|airbnb|ايربنب/i.test(q)) return 'AIRBNB';
  if (/بوكينج|booking/i.test(q)) return 'BOOKING_COM';
  return null;
}

/* ------------------------- shared data ------------------------- */

interface Scope {
  seeAll: boolean;
  createdBy: number | null;
}

function scopeFor(user: AuthUser): Scope {
  const seeAll = channelsSeeAll(user);
  return { seeAll, createdBy: seeAll ? null : user.id };
}

function lineStatus(received: number, net: number): ChannelStayItem['status'] {
  if (received <= 0) return 'EXPECTED';
  if (received < net - 0.005) return 'PARTIAL';
  if (Math.abs(net - received) <= 0.005) return 'RECEIVED';
  return 'VARIANCE';
}

/** Received so far for one stay, from the settlement lines (money actually arrived). */
async function receivedForStay(db: Db, stayId: number): Promise<number> {
  const row = await db
    .prepare('SELECT COALESCE(SUM(received), 0) AS t FROM channel_settlement_lines WHERE stay_id = ?')
    .get(stayId) as { t: number };
  return roundMoney(Number(row.t || 0));
}

/** True when a stay has any settlement line at all (a settlement was generated for it). */
async function stayHasSettlement(db: Db, stayId: number): Promise<boolean> {
  const row = await db.prepare('SELECT 1 AS x FROM channel_settlement_lines WHERE stay_id = ? LIMIT 1').get(stayId) as
    | { x: number }
    | undefined;
  return !!row;
}

interface MonthStayRow {
  id: number;
  guestName: string;
}

/**
 * Checked-out, channel-collected, non-extension stays of one channel
 * whose check-out falls in the month — the exact set
 * generateMonthlySettlement rebuilds from. Scoped when createdBy is set.
 */
async function monthStayIds(
  db: Db,
  pid: number,
  channelId: number,
  periodMonth: string,
  createdBy: number | null
): Promise<MonthStayRow[]> {
  const rows = await db
    .prepare(
      `SELECT s.id, COALESCE(g.full_name_ar, g.full_name, '') AS guest_name
       FROM stays s JOIN bookings b ON b.id = s.booking_id
       LEFT JOIN guests g ON g.id = b.primary_guest_id
       WHERE s.property_id = ? AND b.channel_id = ? AND s.collection_mode = 'CHANNEL_COLLECTED'
         AND s.extension_of_stay_id IS NULL AND s.status = 'CHECKED_OUT'
         AND s.check_out_date >= ? AND s.check_out_date < ?
         ${createdBy !== null ? 'AND b.created_by = ?' : ''}
       ORDER BY s.check_out_date ASC, s.id ASC`
    )
    .all(pid, channelId, `${periodMonth}-01`, nextMonthStart(periodMonth), ...(createdBy !== null ? [createdBy] : [])) as Array<{ id: number; guest_name: string }>;
  return rows.map((r) => ({ id: Number(r.id), guestName: String(r.guest_name || '') }));
}

async function stayItem(db: Db, pid: number, stayId: number, guestName: string): Promise<ChannelStayItem | null> {
  const m = await stayChannelMoney(db, pid, stayId);
  if (!m) return null;
  const received = await receivedForStay(db, stayId);
  const remaining = roundMoney(Math.max(0, m.net - received));
  const status = lineStatus(received, m.net);
  return {
    stayId: m.stayId,
    bookingNumber: m.bookingNumber,
    roomNumber: m.roomNumber,
    guestName,
    checkIn: m.checkIn,
    checkOut: m.checkOut,
    gross: m.gross,
    commissionRate: m.commissionRate,
    commission: m.commission,
    net: m.net,
    received,
    remaining,
    status,
    statusAr: LINE_STATUS_AR[status],
    currency: m.currency,
    hasSettlement: await stayHasSettlement(db, stayId)
  };
}

interface Totals {
  gross: number;
  commission: number;
  net: number;
  received: number;
  remaining: number;
  unconvertedCurrencies: string[];
}

async function totalsOf(db: Db, pid: number, items: ChannelStayItem[], base: string): Promise<Totals> {
  const sum = async (key: 'gross' | 'commission' | 'net' | 'received'): Promise<{ total: number; unconvertedCurrencies: string[] }> => {
    const converted = await sumInBaseCurrency(db,
      pid,
      items.map((i) => ({ amount: Number(i[key] || 0), currency: i.currency || base }))
    );
    return converted;
  };
  const gross = await sum('gross');
  const commission = await sum('commission');
  const net = await sum('net');
  const received = await sum('received');
  const unconverted = [...new Set([...gross.unconvertedCurrencies, ...commission.unconvertedCurrencies, ...net.unconvertedCurrencies, ...received.unconvertedCurrencies])].sort();
  return {
    gross: gross.total,
    commission: commission.total,
    net: net.total,
    received: received.total,
    remaining: roundMoney(Math.max(0, net.total - received.total)),
    unconvertedCurrencies: unconverted
  };
}

async function storedMonthlySettlement(
  db: Db,
  pid: number,
  channelId: number,
  periodMonth: string
): Promise<StoredSettlementInfo | null> {
  const row = await db
    .prepare(
      `SELECT id, status, net_expected, received_total, variance FROM channel_settlements
       WHERE property_id = ? AND channel_id = ? AND period_month = ? AND stay_id IS NULL`
    )
    .get(pid, channelId, periodMonth) as
    | { id: number; status: string; net_expected: number; received_total: number; variance: number }
    | undefined;
  if (!row) return null;
  return {
    id: Number(row.id),
    status: String(row.status),
    statusAr: SETTLEMENT_STATUS_AR[String(row.status)] || String(row.status),
    netExpected: roundMoney(Number(row.net_expected || 0)),
    receivedTotal: roundMoney(Number(row.received_total || 0)),
    variance: roundMoney(Number(row.variance || 0)),
    storedStale: false
  };
}

async function richBase(
  db: Db,
  pid: number,
  section: ChannelsRich['section'],
  periodMonth: string,
  channel: ChannelRow | null,
  scope: Scope
): Promise<Omit<ChannelsRich, 'summary' | 'stays' | 'staysTotal' | 'settlement' | 'channels' | 'booking' | 'unconvertedCurrencies'>> {
  return {
    kind: 'channels',
    section,
    periodMonth,
    periodLabel: monthLabel(periodMonth),
    channelCode: channel ? String(channel.code) : null,
    channelNameAr: channel ? String(channel.name_ar) : null,
    baseCurrency: await getBaseCurrency(db, pid),
    ownOnly: !scope.seeAll
  };
}

function sourcesFor(periodMonth: string): string[] {
  return [`تسويات القنوات • ${monthLabel(periodMonth)}`, 'حسابات 1205/1206'];
}

/* ------------------------- monthly (Booking.com) ------------------------- */

export async function getChannelsMonthlyAnswer(
  db: Db,
  pid: number,
  user: AuthUser,
  opts: { channelCode?: string | null; periodMonth?: string }
): Promise<{ answer: string; rich: ChannelsRich; sources: string[] } | null> {
  if (!canSeeChannels(user)) return null;
  const scope = scopeFor(user);
  const periodMonth = opts.periodMonth || formatDateISO().slice(0, 7);
  const channel = await getChannelByCode(db, pid, opts.channelCode || MONTHLY_CHANNEL_CODE) || await getChannelByCode(db, pid, MONTHLY_CHANNEL_CODE);
  if (!channel) {
    return {
      answer: 'لا توجد قناة بوكينج دوت كوم مسجلة في النظام.',
      rich: {
        ...await richBase(db, pid, 'monthly', periodMonth, null, scope),
        summary: { gross: 0, commission: 0, net: 0, received: 0, remaining: 0, staysCount: 0, settledCount: 0, openCount: 0, commissionRate: null },
        stays: [],
        staysTotal: 0,
        settlement: null,
        channels: [],
        booking: null,
        unconvertedCurrencies: []
      },
      sources: sourcesFor(periodMonth)
    };
  }
  const stayRows = await monthStayIds(db, pid, channel.id, periodMonth, scope.createdBy);
  const items = (await Promise.all(stayRows.map(async (r) => await stayItem(db, pid, r.id, r.guestName)))).filter((x): x is ChannelStayItem => x !== null);
  const totals = await totalsOf(db, pid, items, await getBaseCurrency(db, pid));
  const settledCount = items.filter((i) => i.status === 'RECEIVED').length;
  const openCount = items.length - settledCount;
  const stored = await storedMonthlySettlement(db, pid, channel.id, periodMonth);
  if (stored) {
    stored.storedStale = Math.abs(stored.netExpected - totals.net) > 0.005 || Math.abs(stored.receivedTotal - totals.received) > 0.005;
  }
  const base = await getBaseCurrency(db, pid);
  const fmt = (n: number) => `${n.toLocaleString('en-US')} ${base}`;
  const ownPart = scope.seeAll ? '' : ' (حجوزاتك فقط)';
  const rich: ChannelsRich = {
    ...await richBase(db, pid, 'monthly', periodMonth, channel, scope),
    summary: {
      gross: totals.gross,
      commission: totals.commission,
      net: totals.net,
      received: totals.received,
      remaining: totals.remaining,
      staysCount: items.length,
      settledCount,
      openCount,
      commissionRate: Number(channel.commission_rate || 0)
    },
    stays: items.slice(0, MAX_ITEMS),
    staysTotal: items.length,
    settlement: stored,
    channels: [],
    booking: null,
    unconvertedCurrencies: totals.unconvertedCurrencies
  };
  const lines: string[] = [];
  lines.push(`تسوية ${channel.name_ar} — شهر ${monthLabel(periodMonth)}${ownPart}:`);
  if (items.length === 0) {
    lines.push(`لا توجد حجوزات ${channel.name_ar} غادرت في شهر ${monthLabel(periodMonth)} — فلا تسوية لهذا الشهر بعد.`);
    return { answer: lines.join('\n'), rich, sources: sourcesFor(periodMonth) };
  }
  lines.push(
    `الإجمالي ${fmt(totals.gross)} — العمولة (${Number(channel.commission_rate || 0)}%) ${fmt(totals.commission)} — الصافي المتوقع ${fmt(totals.net)} — وصل فعلًا ${fmt(totals.received)} — والمتبقي من القناة ${fmt(totals.remaining)}.`
  );
  const rows = items
    .map(
      (i) =>
        `غرفة ${i.roomNumber} — ${i.guestName || i.bookingNumber} (${i.bookingNumber}) — غادر ${formatDateAr(i.checkOut)} — إجمالي ${fmt(i.gross)}، عمولة ${fmt(i.commission)}، صافي ${fmt(i.net)}، وصل ${fmt(i.received)} (${i.statusAr})`
    )
    .join('، ');
  lines.push(`الحجوزات (${items.length}): ${rows}.`);
  if (stored) {
    lines.push(
      stored.storedStale
        ? `⚠ التسوية المسجلة قديمة: مسجلة ${stored.statusAr} بصافٍ ${fmt(stored.netExpected)} وواصل ${fmt(stored.receivedTotal)}، بينما الأرقام الحالية أعلاه مختلفة — أعد توليد التسوية من صفحة القنوات.`
        : `التسوية المسجلة: ${stored.statusAr} — صافٍ ${fmt(stored.netExpected)}، وواصل ${fmt(stored.receivedTotal)}${stored.variance !== 0 ? `، وفرق مفتوح ${fmt(stored.variance)}` : ''} — مطابقة للأرقام أعلاه.`
    );
  } else {
    lines.push('لا توجد تسوية مسجلة لهذا الشهر بعد — الأرقام أعلاه من الحجوزات المغادَرة نفسها، وتُولَّد التسوية من صفحة القنوات.');
  }
  lines.push('ده مستحق من القناة مش من الضيف، ولا يُقال عنه «محصَّل» حتى يوصل فعلًا.');
  if (totals.unconvertedCurrencies.length > 0) {
    lines.push(`تنبيه: مبالغ بعملة ${totals.unconvertedCurrencies.join('، ')} لم تدخل الإجمالي لعدم وجود سعر صرف محفوظ.`);
  }
  return { answer: lines.join('\n'), rich, sources: sourcesFor(periodMonth) };
}

/* ------------------------- commission ------------------------- */

export async function getChannelCommissionAnswer(
  db: Db,
  pid: number,
  user: AuthUser,
  opts: { channelCode?: string | null; periodMonth?: string }
): Promise<{ answer: string; rich: ChannelsRich; sources: string[] } | null> {
  if (!canSeeChannels(user)) return null;
  const scope = scopeFor(user);
  const periodMonth = opts.periodMonth || formatDateISO().slice(0, 7);
  const base = await getBaseCurrency(db, pid);
  const fmt = (n: number) => `${n.toLocaleString('en-US')} ${base}`;
  const ownPart = scope.seeAll ? '' : ' (حجوزاتك فقط)';
  const channels = await db
    .prepare('SELECT * FROM channels WHERE property_id = ? AND is_active ORDER BY id ASC')
    .all(pid) as unknown as ChannelRow[];
  const wanted = opts.channelCode ? channels.filter((c) => String(c.code).toUpperCase() === String(opts.channelCode).toUpperCase()) : channels;
  const rows: ChannelCommissionRow[] = [];
  for (const ch of wanted) {
    const stayRows = await monthStayIds(db, pid, ch.id, periodMonth, scope.createdBy);
    const items = (await Promise.all(stayRows.map(async (r) => await stayItem(db, pid, r.id, r.guestName)))).filter((x): x is ChannelStayItem => x !== null);
    const totals = await totalsOf(db, pid, items, base);
    const allTime = await db
      .prepare('SELECT COALESCE(SUM(commission_total), 0) AS t FROM channel_settlements WHERE property_id = ? AND channel_id = ?')
      .get(pid, ch.id) as { t: number };
    rows.push({
      code: String(ch.code),
      nameAr: String(ch.name_ar),
      rate: Number(ch.commission_rate || 0),
      settlementMode: String(ch.settlement_mode || ''),
      monthGross: totals.gross,
      monthCommission: totals.commission,
      monthNet: totals.net,
      monthReceived: totals.received,
      monthRemaining: totals.remaining,
      allTimeCommission: roundMoney(Number(allTime.t || 0))
    });
  }
  const monthCommission = roundMoney(rows.reduce((s, r) => s + r.monthCommission, 0));
  const monthNet = roundMoney(rows.reduce((s, r) => s + r.monthNet, 0));
  const monthReceived = roundMoney(rows.reduce((s, r) => s + r.monthReceived, 0));
  const monthRemaining = roundMoney(rows.reduce((s, r) => s + r.monthRemaining, 0));
  const monthGross = roundMoney(rows.reduce((s, r) => s + r.monthGross, 0));
  const first = wanted[0] || null;
  const rich: ChannelsRich = {
    ...await richBase(db, pid, 'commission', periodMonth, first, scope),
    summary: {
      gross: monthGross,
      commission: monthCommission,
      net: monthNet,
      received: monthReceived,
      remaining: monthRemaining,
      staysCount: 0,
      settledCount: 0,
      openCount: 0,
      commissionRate: first ? Number(first.commission_rate || 0) : null
    },
    stays: [],
    staysTotal: 0,
    settlement: null,
    channels: rows,
    booking: null,
    unconvertedCurrencies: []
  };
  if (rows.length === 0) {
    return {
      answer: 'لا توجد قنوات حجز نشطة مسجلة.',
      rich,
      sources: sourcesFor(periodMonth)
    };
  }
  const lines: string[] = [];
  lines.push(`عمولة القنوات — شهر ${monthLabel(periodMonth)}${ownPart}:`);
  for (const r of rows) {
    lines.push(
      `${r.nameAr}: النسبة في الإعدادات ${r.rate}% — عمولة الشهر ${fmt(r.monthCommission)} على إجمالي ${fmt(r.monthGross)} (صافي ${fmt(r.monthNet)}) — والعمولة كل الفترات ${fmt(r.allTimeCommission)}.`
    );
  }
  lines.push(`إجمالي عمولة الشهر: ${fmt(monthCommission)}.`);
  lines.push('العمولة مصروف (حساب 5205) — بتتسجل على القناة، مش بتتخصم خفيةً من المستحق.');
  return { answer: lines.join('\n'), rich, sources: sourcesFor(periodMonth) };
}

/* ------------------------- Airbnb (per reservation) ------------------------- */

export async function getChannelAirbnbAnswer(
  db: Db,
  pid: number,
  user: AuthUser,
  opts: { periodMonth?: string }
): Promise<{ answer: string; rich: ChannelsRich; sources: string[] } | null> {
  if (!canSeeChannels(user)) return null;
  const scope = scopeFor(user);
  const periodMonth = opts.periodMonth || formatDateISO().slice(0, 7);
  const base = await getBaseCurrency(db, pid);
  const fmt = (n: number) => `${n.toLocaleString('en-US')} ${base}`;
  const ownPart = scope.seeAll ? '' : ' (حجوزاتك فقط)';
  const channel = await getChannelByCode(db, pid, PER_RESERVATION_CHANNEL_CODE);
  if (!channel) {
    return {
      answer: 'لا توجد قناة إير بي إن بي مسجلة في النظام.',
      rich: {
        ...await richBase(db, pid, 'airbnb', periodMonth, null, scope),
        summary: { gross: 0, commission: 0, net: 0, received: 0, remaining: 0, staysCount: 0, settledCount: 0, openCount: 0, commissionRate: null },
        stays: [],
        staysTotal: 0,
        settlement: null,
        channels: [],
        booking: null,
        unconvertedCurrencies: []
      },
      sources: sourcesFor(periodMonth)
    };
  }
  // Stored per-reservation settlements (stay_id set), optionally for one month.
  const storedRows = await db
    .prepare(
      `SELECT cs.id AS settlement_id, cs.status AS settlement_status, s.id AS stay_id,
              COALESCE(g.full_name_ar, g.full_name, '') AS guest_name
       FROM channel_settlements cs
       JOIN stays s ON s.id = cs.stay_id
       JOIN bookings b ON b.id = s.booking_id
       LEFT JOIN guests g ON g.id = b.primary_guest_id
       WHERE cs.property_id = ? AND cs.channel_id = ? AND cs.stay_id IS NOT NULL
         ${opts.periodMonth ? 'AND s.check_out_date >= ? AND s.check_out_date < ?' : ''}
         ${scope.createdBy !== null ? 'AND b.created_by = ?' : ''}
       ORDER BY s.check_out_date ASC, s.id ASC`
    )
    .all(pid, channel.id, ...(opts.periodMonth ? [`${opts.periodMonth}-01`, nextMonthStart(opts.periodMonth)] : []), ...(scope.createdBy !== null ? [scope.createdBy] : [])) as Array<{
    settlement_id: number;
    settlement_status: string;
    stay_id: number;
    guest_name: string;
  }>;
  const items: ChannelStayItem[] = [];
  const settledIds = new Set<number>();
  for (const row of storedRows) {
    const item = await stayItem(db, pid, Number(row.stay_id), String(row.guest_name || ''));
    if (item) {
      items.push(item);
      settledIds.add(Number(row.stay_id));
    }
  }
  // Checked-out Airbnb stays with NO settlement yet — computed the same
  // way, shown as «بلا تسوية مسجلة». With no month filter this covers
  // every checked-out stay, not just this month's.
  const unsettledRows = opts.periodMonth
    ? await monthStayIds(db, pid, channel.id, opts.periodMonth, scope.createdBy)
    : (await db
        .prepare(
          `SELECT s.id, COALESCE(g.full_name_ar, g.full_name, '') AS guest_name
           FROM stays s JOIN bookings b ON b.id = s.booking_id
           LEFT JOIN guests g ON g.id = b.primary_guest_id
           WHERE s.property_id = ? AND b.channel_id = ? AND s.collection_mode = 'CHANNEL_COLLECTED'
             AND s.extension_of_stay_id IS NULL AND s.status = 'CHECKED_OUT'
             ${scope.createdBy !== null ? 'AND b.created_by = ?' : ''}
           ORDER BY s.check_out_date ASC, s.id ASC`
        )
        .all(pid, channel.id, ...(scope.createdBy !== null ? [scope.createdBy] : [])) as Array<{ id: number; guest_name: string }>).map((r) => ({
        id: Number(r.id),
        guestName: String(r.guest_name || '')
      }));
  for (const r of unsettledRows) {
    if (settledIds.has(r.id)) continue;
    const item = await stayItem(db, pid, r.id, r.guestName);
    if (item) items.push(item);
  }
  items.sort((a, b) => (a.checkOut < b.checkOut ? -1 : a.checkOut > b.checkOut ? 1 : a.stayId - b.stayId));
  const totals = await totalsOf(db, pid, items, base);
  const settledCount = items.filter((i) => i.status === 'RECEIVED').length;
  const rich: ChannelsRich = {
    ...await richBase(db, pid, 'airbnb', periodMonth, channel, scope),
    summary: {
      gross: totals.gross,
      commission: totals.commission,
      net: totals.net,
      received: totals.received,
      remaining: totals.remaining,
      staysCount: items.length,
      settledCount,
      openCount: items.length - settledCount,
      commissionRate: Number(channel.commission_rate || 0)
    },
    stays: items.slice(0, MAX_ITEMS),
    staysTotal: items.length,
    settlement: null,
    channels: [],
    booking: null,
    unconvertedCurrencies: totals.unconvertedCurrencies
  };
  const monthPart = opts.periodMonth ? ` — شهر ${monthLabel(periodMonth)}` : '';
  const lines: string[] = [];
  lines.push(`تسوية إير بي إن بي — لكل حجز على حدة${monthPart}${ownPart}:`);
  if (items.length === 0) {
    lines.push(
      opts.periodMonth
        ? `لا توجد حجوزات إير بي إن بي غادرت في شهر ${monthLabel(periodMonth)} — فلا تسوية لهذا الشهر بعد.`
        : 'لا توجد حجوزات إير بي إن بي مسجلة — فلا تسوية بعد.'
    );
    return { answer: lines.join('\n'), rich, sources: sourcesFor(periodMonth) };
  }
  lines.push(
    `الإجمالي ${fmt(totals.gross)} — العمولة (${Number(channel.commission_rate || 0)}%) ${fmt(totals.commission)} — الصافي المتوقع ${fmt(totals.net)} — وصل فعلًا ${fmt(totals.received)} — والمتبقي من القناة ${fmt(totals.remaining)}.`
  );
  const rows = items
    .map(
      (i) =>
        `غرفة ${i.roomNumber} — ${i.guestName || i.bookingNumber} (${i.bookingNumber}) — غادر ${formatDateAr(i.checkOut)} — إجمالي ${fmt(i.gross)}، عمولة ${fmt(i.commission)}، صافي ${fmt(i.net)}، وصل ${fmt(i.received)} (${i.statusAr})${i.hasSettlement ? '' : ' — بلا تسوية مسجلة'}`
    )
    .join('، ');
  lines.push(`الحجوزات (${items.length}): ${rows}.`);
  lines.push('إير بي إن بي بتتحاسب لكل حجز لوحده، مش شهريًا زي بوكينج — ولا يُقال عن حجز «محصَّل» حتى يوصل فعلًا.');
  if (totals.unconvertedCurrencies.length > 0) {
    lines.push(`تنبيه: مبالغ بعملة ${totals.unconvertedCurrencies.join('، ')} لم تدخل الإجمالي لعدم وجود سعر صرف محفوظ.`);
  }
  return { answer: lines.join('\n'), rich, sources: sourcesFor(periodMonth) };
}

/* ------------------------- collection status ------------------------- */

export async function getChannelCollectionAnswer(
  db: Db,
  pid: number,
  user: AuthUser,
  opts: { channelCode?: string | null; bookingNumber?: string | null; roomNumber?: string | null }
): Promise<{ answer: string; rich: ChannelsRich; sources: string[] } | null> {
  if (!canSeeChannels(user)) return null;
  const scope = scopeFor(user);
  const periodMonth = formatDateISO().slice(0, 7);
  const base = await getBaseCurrency(db, pid);
  const fmt = (n: number) => `${n.toLocaleString('en-US')} ${base}`;
  const ownPart = scope.seeAll ? '' : ' (حجوزاتك فقط)';

  // One booking: resolve by booking number, else by room's current/staying channel booking.
  let bookingId: number | null = null;
  if (opts.bookingNumber) {
    const row = await db
      .prepare('SELECT id FROM bookings WHERE property_id = ? AND booking_number = ?')
      .get(pid, String(opts.bookingNumber).toUpperCase()) as { id: number } | undefined;
    bookingId = row ? Number(row.id) : null;
  } else if (opts.roomNumber) {
    const room = await db.prepare('SELECT id FROM rooms WHERE property_id = ? AND room_number = ?').get(pid, String(opts.roomNumber)) as
      | { id: number }
      | undefined;
    if (room) {
      const row = await db
        .prepare(
          `SELECT s.booking_id AS id FROM stays s JOIN bookings b ON b.id = s.booking_id
           WHERE s.property_id = ? AND s.room_id = ? AND b.channel_id IS NOT NULL
             AND s.collection_mode = 'CHANNEL_COLLECTED' AND s.status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT')
           ORDER BY s.check_out_date DESC, s.id DESC LIMIT 1`
        )
        .get(pid, room.id) as { id: number } | undefined;
      bookingId = row ? Number(row.id) : null;
    }
  }

  if (bookingId !== null) {
    const booking = await db
      .prepare(
        `SELECT b.*, c.name_ar AS channel_name_ar, c.code AS channel_code
         FROM bookings b LEFT JOIN channels c ON c.id = b.channel_id
         WHERE b.id = ? AND b.property_id = ?`
      )
      .get(bookingId, pid) as
      | { id: number; booking_number: string; channel_id: number | null; channel_name_ar: string | null; channel_code: string | null; currency: string; created_by: number | null }
      | undefined;
    if (!booking || !booking.channel_id) {
      return {
        answer: `الحجز ${opts.bookingNumber || `غرفة ${opts.roomNumber}`} ليس حجز قناة — لا يوجد مستحق من قناة عليه.`,
        rich: {
          ...await richBase(db, pid, 'collection', periodMonth, null, scope),
          summary: { gross: 0, commission: 0, net: 0, received: 0, remaining: 0, staysCount: 0, settledCount: 0, openCount: 0, commissionRate: null },
          stays: [],
          staysTotal: 0,
          settlement: null,
          channels: [],
          booking: null,
          unconvertedCurrencies: []
        },
        sources: sourcesFor(periodMonth)
      };
    }
    if (!scope.seeAll && booking.created_by !== user.id) {
      return {
        answer: 'مش قادر أساعدك في النقطة دي — اسألني عن حاجة من شغلك اليومي وأنا أجاوبك من البيانات الحية.',
        rich: {
          ...await richBase(db, pid, 'collection', periodMonth, null, scope),
          summary: { gross: 0, commission: 0, net: 0, received: 0, remaining: 0, staysCount: 0, settledCount: 0, openCount: 0, commissionRate: null },
          stays: [],
          staysTotal: 0,
          settlement: null,
          channels: [],
          booking: null,
          unconvertedCurrencies: []
        },
        sources: sourcesFor(periodMonth)
      };
    }
    const channel = await getChannelById(db, pid, booking.channel_id);
    const stays = await db
      .prepare(
        `SELECT s.id, COALESCE(g.full_name_ar, g.full_name, '') AS guest_name
         FROM stays s JOIN bookings b ON b.id = s.booking_id
         LEFT JOIN guests g ON g.id = b.primary_guest_id
         WHERE s.booking_id = ? AND s.collection_mode = 'CHANNEL_COLLECTED'
           AND s.extension_of_stay_id IS NULL AND s.status NOT IN ('CANCELLED','NO_SHOW')
         ORDER BY s.id ASC`
      )
      .all(bookingId) as Array<{ id: number; guest_name: string }>;
    const items = (await Promise.all(stays.map(async (r) => await stayItem(db, pid, Number(r.id), String(r.guest_name || ''))))).filter((x): x is ChannelStayItem => x !== null);
    const totals = await totalsOf(db, pid, items, base);
    const { outstanding } = await getChannelOutstanding(db, pid, bookingId);
    const collected = items.length > 0 && outstanding <= 0.005;
    const payouts = await db
      .prepare(
        `SELECT p.reference, p.received_date, SUM(a.amount) AS amount, p.currency
         FROM channel_payout_allocations a
         JOIN channel_payouts p ON p.id = a.payout_id
         JOIN channel_settlement_lines l ON l.id = a.settlement_line_id
         WHERE l.stay_id IN (SELECT id FROM stays WHERE booking_id = ?)
         GROUP BY p.id ORDER BY p.received_date DESC, p.id DESC`
      )
      .all(bookingId) as Array<{ reference: string; received_date: string; amount: number; currency: string }>;
    const info: BookingChannelInfo = {
      bookingNumber: String(booking.booking_number),
      channelNameAr: String(booking.channel_name_ar || ''),
      currency: String(booking.currency || base),
      collected,
      outstanding: roundMoney(outstanding),
      gross: totals.gross,
      commission: totals.commission,
      net: totals.net,
      received: totals.received,
      payouts: payouts.map((p) => ({ reference: String(p.reference), receivedDate: String(p.received_date), amount: roundMoney(Number(p.amount || 0)), currency: String(p.currency) }))
    };
    const rich: ChannelsRich = {
      ...await richBase(db, pid, 'collection', periodMonth, channel || null, scope),
      summary: {
        gross: totals.gross,
        commission: totals.commission,
        net: totals.net,
        received: totals.received,
        remaining: totals.remaining,
        staysCount: items.length,
        settledCount: items.filter((i) => i.status === 'RECEIVED').length,
        openCount: items.filter((i) => i.status !== 'RECEIVED').length,
        commissionRate: channel ? Number(channel.commission_rate || 0) : null
      },
      stays: items.slice(0, MAX_ITEMS),
      staysTotal: items.length,
      settlement: null,
      channels: [],
      booking: info,
      unconvertedCurrencies: totals.unconvertedCurrencies
    };
    const lines: string[] = [];
    lines.push(`حجز ${info.bookingNumber} (${info.channelNameAr})${ownPart}:`);
    lines.push(
      `الإجمالي ${fmt(totals.gross)} — العمولة ${fmt(totals.commission)} — الصافي ${fmt(totals.net)} — وصل فعلًا ${fmt(totals.received)} — والمتبقي ${fmt(totals.remaining)}.`
    );
    if (collected) {
      lines.push('متحصلة بالكامل ✓ — وصل الصافي كاملًا من القناة.');
    } else {
      lines.push(`لسه ما اتحصلش — المتبقي ${fmt(roundMoney(outstanding))} من القناة، وما يتقالش «محصَّل» حتى يوصل فعلًا.`);
    }
    if (payouts.length > 0) {
      lines.push(
        `الدفعات المسجلة: ${payouts.map((p) => `${fmt(Number(p.amount || 0))} — مرجع ${p.reference} (${p.received_date})`).join('، ')}.`
      );
    }
    return { answer: lines.join('\n'), rich, sources: sourcesFor(periodMonth) };
  }

  // No single booking: per-channel collection status (all in-scope channel bookings).
  const channel = opts.channelCode ? await getChannelByCode(db, pid, opts.channelCode) : null;
  const channels = await db
    .prepare('SELECT * FROM channels WHERE property_id = ? AND is_active ORDER BY id ASC')
    .all(pid) as unknown as ChannelRow[];
  const wanted = channel ? channels.filter((c) => c.id === channel.id) : channels;
  const allItems: ChannelStayItem[] = [];
  for (const ch of wanted) {
    const rows = await db
      .prepare(
        `SELECT s.id, COALESCE(g.full_name_ar, g.full_name, '') AS guest_name
         FROM stays s JOIN bookings b ON b.id = s.booking_id
         LEFT JOIN guests g ON g.id = b.primary_guest_id
         WHERE s.property_id = ? AND b.channel_id = ? AND s.collection_mode = 'CHANNEL_COLLECTED'
           AND s.extension_of_stay_id IS NULL AND s.status NOT IN ('CANCELLED','NO_SHOW')
           ${scope.createdBy !== null ? 'AND b.created_by = ?' : ''}
         ORDER BY s.check_out_date ASC, s.id ASC`
      )
      .all(pid, ch.id, ...(scope.createdBy !== null ? [scope.createdBy] : [])) as Array<{ id: number; guest_name: string }>;
    for (const r of rows) {
      const item = await stayItem(db, pid, Number(r.id), String(r.guest_name || ''));
      if (item) allItems.push(item);
    }
  }
  const totals = await totalsOf(db, pid, allItems, base);
  const settledCount = allItems.filter((i) => i.status === 'RECEIVED').length;
  const rich: ChannelsRich = {
    ...await richBase(db, pid, 'collection', periodMonth, channel || null, scope),
    summary: {
      gross: totals.gross,
      commission: totals.commission,
      net: totals.net,
      received: totals.received,
      remaining: totals.remaining,
      staysCount: allItems.length,
      settledCount,
      openCount: allItems.length - settledCount,
      commissionRate: channel ? Number(channel.commission_rate || 0) : null
    },
    stays: allItems.slice(0, MAX_ITEMS),
    staysTotal: allItems.length,
    settlement: null,
    channels: [],
    booking: null,
    unconvertedCurrencies: totals.unconvertedCurrencies
  };
  const lines: string[] = [];
  const who = channel ? channel.name_ar : 'القنوات';
  lines.push(`تحصيل ${who}${ownPart}:`);
  if (allItems.length === 0) {
    lines.push('لا توجد حجوزات قنوات مفتوحة — فلا مستحق قيد التحصيل.');
    return { answer: lines.join('\n'), rich, sources: sourcesFor(periodMonth) };
  }
  lines.push(
    `الصافي المتوقع ${fmt(totals.net)} — وصل فعلًا ${fmt(totals.received)} — والمتبقي ${fmt(totals.remaining)} على ${allItems.length} حجوزات (${settledCount} متحصلة بالكامل، ${allItems.length - settledCount} لسه).`
  );
  const today = formatDateISO();
  const open = allItems.filter((i) => i.status !== 'RECEIVED');
  const openLeft = open.filter((i) => i.checkOut < today);
  const openStaying = open.filter((i) => i.checkOut >= today);
  if (openLeft.length > 0) {
    lines.push(
      `غادر ولسه ما اتحصلش: ${openLeft.slice(0, MAX_ITEMS).map((i) => `غرفة ${i.roomNumber} (${i.bookingNumber}) — متبقي ${fmt(i.remaining)}`).join('، ')}${openLeft.length > MAX_ITEMS ? ` — و${openLeft.length - MAX_ITEMS} أخرى` : ''}.`
    );
  }
  if (openStaying.length > 0) {
    lines.push(`ومنها ${openStaying.length} حجوزات لسه مقيمة أو مؤكدة — هتتحصل بعد المغادرة.`);
  }
  if (open.length === 0 && allItems.length > 0) {
    lines.push('كل حجوزات القنوات متحصلة بالكامل ✓.');
  }
  lines.push('«محصَّل» يعني الفلوس وصلت فعلًا — المتوقع لا يُحسب محصَّلًا.');
  return { answer: lines.join('\n'), rich, sources: sourcesFor(periodMonth) };
}
