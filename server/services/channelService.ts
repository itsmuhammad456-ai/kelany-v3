import type { Db } from '../db/database.ts';
import { addDaysISO, formatDateISO, parseStrictMoney, parseStrictRate, roundMoney } from '../utils/crypto.ts';
import { getAccountIdByRole, getCostCenterIdByCode, postJournalEntry } from './accountingService.ts';
import { applyContainerDelta, assertContainerCurrency, getContainerOrThrow } from './cashContainerService.ts';
import { getBaseCurrency } from './fxService.ts';
import { emitNotification } from './notificationService.ts';
import { getDb, withTransaction } from '../db/database.ts';
import { randomBytes } from 'node:crypto';

/** SQLite 'YYYY-MM-DD HH:MM:SS' (UTC, same as datetime('now')). */
function nowSql(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}


export class ChannelError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export type CollectionMode = 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED';

export function computeChannelMoney(gross: number, commissionRate: number): { gross: number; commission: number; net: number } {
  const g = roundMoney(gross);
  const commission = roundMoney((g * Number(commissionRate || 0)) / 100);
  return { gross: g, commission, net: roundMoney(g - commission) };
}

export function newExportToken(): string {
  return randomBytes(16).toString('hex');
}

export function channelArRole(channelCode: string): string {
  return channelCode === 'AIRBNB' ? 'CHANNEL_AR_AIRBNB' : 'CHANNEL_AR_BOOKING_COM';
}

export interface ChannelRow {
  id: number;
  property_id: number;
  code: string;
  name_ar: string;
  name_en: string;
  commission_rate: number;
  settlement_mode: 'MONTHLY' | 'PER_RESERVATION';
  default_collection_mode: CollectionMode;
  payout_container_id: number | null;
  booking_source_id: number | null;
  is_active: number;
}

export async function getChannelById(db: Db, propertyId: number, channelId: number): Promise<ChannelRow | undefined> {
  return await db.prepare('SELECT * FROM channels WHERE id = ? AND property_id = ?').get(channelId, propertyId) as ChannelRow | undefined;
}

export async function getChannelByCode(db: Db, propertyId: number, code: string): Promise<ChannelRow | undefined> {
  return await db.prepare('SELECT * FROM channels WHERE property_id = ? AND code = ?').get(propertyId, code) as ChannelRow | undefined;
}

/** Channel nightly rate for (channel, room type, date) — null = fall back to the room's own rate. */
export async function getChannelNightlyRate(db: Db, propertyId: number, channelId: number, roomTypeId: number, date: string): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT nightly_rate FROM channel_room_rates
        WHERE property_id = ? AND channel_id = ? AND room_type_id = ? AND is_active = true
          AND (valid_from IS NULL OR valid_from <= ?) AND (valid_to IS NULL OR valid_to >= ?)
        ORDER BY valid_from DESC LIMIT 1`
    )
    .get(propertyId, channelId, roomTypeId, date, date) as { nightly_rate: number } | undefined;
  return row ? Number(row.nightly_rate) : null;
}

// ─── iCal parsing (RFC 5545) ───────────────────────────────────────────────

export interface ParsedIcalEvent {
  uid: string;
  start: string; // YYYY-MM-DD hotel-local, first night
  end: string; // YYYY-MM-DD hotel-local, exclusive check-out
  summary: string;
  status: string;
  dtstamp: string;
  sequence: number;
}

export interface ParsedIcal {
  valid: boolean;
  events: ParsedIcalEvent[];
  skipped: number;
  notes: string[];
}

function cairoDateFromUtcInstant(utcMs: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(utcMs));
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function parseIcalDate(value: string, params: string): { date: string; isDateTime: boolean } | null {
  const v = value.trim();
  // DATE form: 20261205
  if (/^\d{8}$/.test(v)) return { date: `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`, isDateTime: false };
  // DATE-TIME form: 20261205T140000Z | 20261205T140000
  const m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  if (z === 'Z') {
    const utcMs = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
    return { date: cairoDateFromUtcInstant(utcMs), isDateTime: true };
  }
  if (/TZID=Africa\/Cairo/i.test(params)) {
    // Wall time in Cairo: the local date is the date part itself.
    return { date: `${y}-${mo}-${d}`, isDateTime: true };
  }
  // Floating time: record the assumption (date part) — never silently treat as UTC.
  return { date: `${y}-${mo}-${d}`, isDateTime: true };
}

export function parseIcal(text: string, channelCode: string): ParsedIcal {
  const notes: string[] = [];
  if (!text || !/BEGIN:VCALENDAR/i.test(text)) return { valid: false, events: [], skipped: 0, notes: ['Not an iCalendar feed (no BEGIN:VCALENDAR)'] };
  // Unfold: CRLF (or LF) + single space/tab is a continuation line.
  const unfolded = text.replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);
  const events: ParsedIcalEvent[] = [];
  let skipped = 0;
  let inEvent = false;
  let props: Record<string, { params: string; value: string }> = {};
  const flush = () => {
    if (!inEvent) return;
    inEvent = false;
    const uid = props.UID?.value?.trim();
    const startRaw = props.DTSTART;
    if (!uid || !startRaw) {
      skipped += 1;
      return;
    }
    const start = parseIcalDate(startRaw.value, startRaw.params);
    if (!start) {
      skipped += 1;
      notes.push(`Skipped UID ${uid}: unparseable DTSTART`);
      return;
    }
    let end: { date: string; isDateTime: boolean } | null = null;
    if (props.DTEND) end = parseIcalDate(props.DTEND.value, props.DTEND.params);
    if (!end) {
      if (start.isDateTime) {
        // DATE-TIME with no DTEND ends at the same moment: 0 nights — skip, never invent a duration.
        skipped += 1;
        notes.push(`Skipped UID ${uid}: date-time event with no end (0 nights)`);
        return;
      }
      end = { date: addDaysISO(start.date, 1), isDateTime: false };
    }
    if (end.date <= start.date) {
      skipped += 1;
      notes.push(`Skipped UID ${uid}: 0-night event (${start.date} → ${end.date})`);
      return;
    }
    const summary = (props.SUMMARY?.value || '').trim();
    const status = (props.STATUS?.value || '').trim().toUpperCase();
    events.push({
      uid,
      start: start.date,
      end: end.date,
      summary,
      status,
      dtstamp: (props.DTSTAMP?.value || '').trim(),
      sequence: Number(props.SEQUENCE?.value || 0) || 0
    });
    props = {};
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^BEGIN:VEVENT$/i.test(line)) {
      inEvent = true;
      props = {};
      continue;
    }
    if (/^END:VEVENT$/i.test(line)) {
      flush();
      continue;
    }
    if (!inEvent) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const left = line.slice(0, colon);
    const value = line.slice(colon + 1);
    const semi = left.indexOf(';');
    const name = (semi < 0 ? left : left.slice(0, semi)).toUpperCase();
    const params = semi < 0 ? '' : left.slice(semi + 1);
    if (['UID', 'DTSTART', 'DTEND', 'SUMMARY', 'STATUS', 'DTSTAMP', 'SEQUENCE', 'DESCRIPTION'].includes(name)) {
      props[name] = { params, value };
    }
    // RRULE / EXDATE / VALARM / VTODO / VJOURNAL are ignored without failing.
  }
  // Deduplicate same UID inside one feed: newer DTSTAMP/SEQUENCE wins.
  const byUid = new Map<string, ParsedIcalEvent>();
  for (const ev of events) {
    const prev = byUid.get(ev.uid);
    if (!prev || ev.sequence > prev.sequence || (ev.sequence === prev.sequence && ev.dtstamp >= prev.dtstamp)) {
      byUid.set(ev.uid, ev);
    }
  }
  const deduped = [...byUid.values()];
  // Kind is derived at import time from SUMMARY + channel; keep raw summary here.
  void channelCode;
  return { valid: true, events: deduped, skipped, notes };
}

export function kindForEvent(channelCode: string, summary: string): { kind: 'RESERVATION' | 'BLOCK'; indistinguishable: number } {
  if (channelCode === 'BOOKING_COM') return { kind: 'RESERVATION', indistinguishable: 1 };
  if (/not available/i.test(summary)) return { kind: 'BLOCK', indistinguishable: 0 };
  return { kind: 'RESERVATION', indistinguishable: 0 };
}

// ─── Conflicts ─────────────────────────────────────────────────────────────

export interface ConflictHit {
  blockId: number;
  stayId: number;
  roomId: number;
  overlapStart: string;
  overlapEnd: string;
}

/** Rooms a block on `roomId` occupies: the room itself + suite siblings (a block on one child blocks the whole suite). */
export async function roomsCoveredByBlock(db: Db, propertyId: number, roomId: number): Promise<number[]> {
  const rooms = [roomId];
  const suite = await db
    .prepare('SELECT suite_id FROM suite_rooms WHERE property_id = ? AND room_id = ? LIMIT 1')
    .get(propertyId, roomId) as { suite_id: number } | undefined;
  if (suite) {
    const sibs = await db.prepare('SELECT room_id FROM suite_rooms WHERE property_id = ? AND suite_id = ?').all(propertyId, suite.suite_id) as Array<{ room_id: number }>;
    for (const s of sibs) if (!rooms.includes(s.room_id)) rooms.push(s.room_id);
  }
  return rooms;
}

export async function detectConflictsForBlock(db: Db, propertyId: number, blockId: number): Promise<ConflictHit[]> {
  const block = await db.prepare('SELECT * FROM channel_blocks WHERE id = ? AND property_id = ?').get(blockId, propertyId) as
    | { id: number; room_id: number; start_date: string; end_date: string; status: string }
    | undefined;
  if (!block || block.status === 'RELEASED') return [];
  const roomIds = await roomsCoveredByBlock(db, propertyId, block.room_id);
  const placeholders = roomIds.map(() => '?').join(',');
  const stays = await db
    .prepare(
      `SELECT s.id, s.room_id, s.check_in_date, s.check_out_date
       FROM stays s WHERE s.property_id = ? AND s.room_id IN (${placeholders})
         AND s.status IN ('CONFIRMED','TENTATIVE','CHECKED_IN')
         AND s.check_in_date < ? AND s.check_out_date > ?`
    )
    .all(propertyId, ...roomIds, block.end_date, block.start_date) as Array<{ id: number; room_id: number; check_in_date: string; check_out_date: string }>;
  const hits: ConflictHit[] = [];
  for (const st of stays) {
    const overlapStart = st.check_in_date > block.start_date ? st.check_in_date : block.start_date;
    const overlapEnd = st.check_out_date < block.end_date ? st.check_out_date : block.end_date;
    const existing = await db
      .prepare("SELECT id FROM channel_conflicts WHERE property_id = ? AND channel_block_id = ? AND stay_id = ? AND status = 'OPEN'")
      .get(propertyId, block.id, st.id) as { id: number } | undefined;
    if (existing) {
      hits.push({ blockId: block.id, stayId: st.id, roomId: st.room_id, overlapStart, overlapEnd });
      continue;
    }
    await db.prepare(
      `INSERT INTO channel_conflicts (property_id, channel_block_id, stay_id, room_id, overlap_start, overlap_end)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(propertyId, block.id, st.id, st.room_id, overlapStart, overlapEnd);
    hits.push({ blockId: block.id, stayId: st.id, roomId: st.room_id, overlapStart, overlapEnd });
    await db.prepare("UPDATE channel_blocks SET status = 'CONFLICT' WHERE id = ?").run(block.id);
    const roomNo = (await db.prepare('SELECT room_number FROM rooms WHERE id = ?').get(st.room_id) as { room_number: string } | undefined)?.room_number || String(st.room_id);
    const ch = await db.prepare('SELECT c.name_ar FROM channel_listings cl JOIN channels c ON c.id = cl.channel_id WHERE cl.id = (SELECT channel_listing_id FROM channel_blocks WHERE id = ?)').get(block.id) as { name_ar: string } | undefined;
    await emitNotification(db, {
      propertyId,
      type: 'RESERVATION',
      severity: 'error',
      audience: { roleCodes: ['HOTEL_MANAGER', 'FRONT_DESK_MANAGER'] },
      titleAr: `تعارض قناة — غرفة ${roomNo}`,
      titleEn: `Channel conflict — room ${roomNo}`,
      bodyAr: `حجز من ${ch?.name_ar || 'قناة'} (${overlapStart} ← ${overlapEnd}) يتعارض مع حجز كيلاني موجود في غرفة ${roomNo}. لم يتم إلغاء أو نقل أي حجز — القرار للمدير.`,
      bodyEn: `A ${ch?.name_ar || 'channel'} block (${overlapStart} → ${overlapEnd}) overlaps an existing Kelany stay in room ${roomNo}. Nothing was cancelled or moved — the manager decides.`,
      linkRoute: '/channels',
      entityType: 'CHANNEL_BLOCK',
      entityId: block.id,
      data: { blockId: block.id, stayId: st.id, roomId: st.room_id },
      dedupKey: `CHANNEL_CONFLICT:${block.id}:${st.id}`
    });
  }
  return hits;
}

// ─── Import (snapshot diff) ────────────────────────────────────────────────

export interface ImportResult {
  runId: number;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED';
  eventsSeen: number;
  eventsNew: number;
  eventsUpdated: number;
  eventsReleased: number;
  conflictsNew: number;
  skipped: number;
  error?: string;
  notes: string[];
}

export async function fetchFeedText(url: string): Promise<{ ok: boolean; httpStatus: number; text: string; error?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, httpStatus: 0, text: '', error: 'Invalid feed URL' };
  }
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !isLocal) {
    return { ok: false, httpStatus: 0, text: '', error: 'Feed URL must be https (http is allowed only for localhost test feeds)' };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { Accept: 'text/calendar, text/plain, */*' } });
    if (res.status !== 200) return { ok: false, httpStatus: res.status, text: '', error: `Feed returned HTTP ${res.status}` };
    const text = await res.text();
    if (text.length > 2 * 1024 * 1024) return { ok: false, httpStatus: 200, text: '', error: 'Feed too large (> 2 MB)' };
    if (!text.trim()) return { ok: false, httpStatus: 200, text: '', error: 'Feed is empty' };
    return { ok: true, httpStatus: 200, text };
  } catch (e) {
    return { ok: false, httpStatus: 0, text: '', error: e instanceof Error ? e.message : 'Fetch failed' };
  } finally {
    clearTimeout(timer);
  }
}

async function failRun(db: Db, propertyId: number, listingId: number | null, trigger: string, error: string, httpStatus?: number): Promise<ImportResult> {
  const runId = Number(
    (await db.prepare(
      `INSERT INTO channel_sync_runs (property_id, channel_listing_id, trigger, finished_at, status, http_status, error_text)
       VALUES (?, ?, ?, ?, 'FAILED', ?, ?)`
    ).run(propertyId, listingId, trigger, nowSql(), httpStatus ?? null, error)).lastInsertRowid
  );
  if (listingId) {
    await db.prepare("UPDATE channel_listings SET last_import_status = 'FAILED', last_error = ? WHERE id = ? AND property_id = ?").run(error.slice(0, 500), listingId, propertyId);
    // 3 consecutive failures → manager notification (blocks are NOT released — stale blocks stay in force).
    const fails = await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM channel_sync_runs
         WHERE channel_listing_id = ? AND status = 'FAILED'
           AND id > COALESCE((SELECT MAX(id) FROM channel_sync_runs WHERE channel_listing_id = ? AND status IN ('SUCCESS','PARTIAL')), 0)`
      )
      .get(listingId, listingId) as { cnt: number };
    if (fails.cnt >= 3) {
      await emitNotification(db, {
        propertyId,
        type: 'SYSTEM',
        severity: 'error',
        audience: { roleCodes: ['HOTEL_MANAGER', 'FRONT_DESK_MANAGER'] },
        titleAr: 'فشل مزامنة قناة 3 مرات متتالية',
        titleEn: 'Channel sync failed 3 times in a row',
        bodyAr: `تعذّر جلب تقويم القناة 3 مرات متتالية (${error.slice(0, 120)}). الحجوزات المحظورة القديمة ما زالت سارية — لن تُفتح ليالٍ مباعة بسبب فشل الجلب.`,
        bodyEn: `Channel calendar fetch failed 3 times in a row (${error.slice(0, 120)}). Old blocks stay in force — no sold nights are reopened by a failed fetch.`,
        linkRoute: '/channels',
        entityType: 'CHANNEL_LISTING',
        entityId: listingId,
        dedupKey: `CHANNEL_SYNC_FAIL:${listingId}`
      });
    }
  }
  return { runId, status: 'FAILED', eventsSeen: 0, eventsNew: 0, eventsUpdated: 0, eventsReleased: 0, conflictsNew: 0, skipped: 0, error, notes: [] };
}

export async function importListingFeed(
  db: Db,
  propertyId: number,
  listingId: number,
  opts: { trigger?: 'SCHEDULE' | 'MANUAL' | 'APP_OPEN'; rawText?: string; userId?: number }
): Promise<ImportResult> {
  const trigger = opts.trigger || 'MANUAL';
  const listing = await db.prepare('SELECT * FROM channel_listings WHERE id = ? AND property_id = ?').get(listingId, propertyId) as
    | { id: number; channel_id: number; room_id: number | null; suite_id: number | null; feed_import_url: string; is_active: number }
    | undefined;
  if (!listing) return await failRun(db, propertyId, listingId, trigger, 'Listing not found');
  if (!listing.is_active) return await failRun(db, propertyId, listingId, trigger, 'Listing is inactive');
  const channel = await getChannelById(db, propertyId, listing.channel_id);
  if (!channel) return await failRun(db, propertyId, listingId, trigger, 'القناة غير موجودة');

  let text = opts.rawText;
  let httpStatus = 200;
  if (text === undefined) {
    const url = String(listing.feed_import_url || '').replace(/^webcal:\/\//i, 'https://');
    if (!url) return await failRun(db, propertyId, listingId, trigger, 'No feed URL configured for this listing');
    const fetched = await fetchFeedText(url);
    if (!fetched.ok) return await failRun(db, propertyId, listingId, trigger, fetched.error || 'Fetch failed', fetched.httpStatus || undefined);
    text = fetched.text;
    httpStatus = fetched.httpStatus;
  }

  const parsed = parseIcal(text, channel.code);
  if (!parsed.valid) {
    // Unparseable body = failed fetch: change NOTHING.
    return await failRun(db, propertyId, listingId, trigger, parsed.notes[0] || 'Unparseable feed', httpStatus);
  }
  const hasVeventMarkers = /BEGIN:VEVENT/i.test(text);
  if (parsed.events.length === 0 && parsed.skipped > 0 && hasVeventMarkers) {
    // A feed that HAS events but none usable: do not release blocks on it.
    return await failRun(db, propertyId, listingId, trigger, `Feed has events but none could be parsed (${parsed.skipped} skipped)`, httpStatus);
  }

  // Target rooms: a suite listing blocks every child room; a room listing blocks that room.
  let targetRoomIds: number[] = [];
  if (listing.suite_id) {
    targetRoomIds = (await db.prepare('SELECT room_id FROM suite_rooms WHERE property_id = ? AND suite_id = ? ORDER BY sort_order ASC').all(propertyId, listing.suite_id) as Array<{ room_id: number }>).map((r) => r.room_id);
  } else if (listing.room_id) {
    targetRoomIds = [listing.room_id];
  }
  if (targetRoomIds.length === 0) return await failRun(db, propertyId, listingId, trigger, 'Listing is not mapped to any room');

  const result = await withTransaction(async (): Promise<ImportResult> => {
    const db = getDb();
    const runId = Number(
      (await db.prepare(
        `INSERT INTO channel_sync_runs (property_id, channel_listing_id, trigger, status) VALUES (?, ?, ?, 'RUNNING')`
      ).run(propertyId, listingId, trigger)).lastInsertRowid
    );
    const seenUids = new Set<string>();
    let eventsNew = 0;
    let eventsUpdated = 0;
    let conflictsNew = 0;
    const horizonStart = addDaysISO(formatDateISO(), -7);
    const horizonEnd = addDaysISO(formatDateISO(), 730);
    for (const ev of parsed.events) {
      if (ev.end <= horizonStart || ev.start >= horizonEnd) continue;
      seenUids.add(ev.uid);
      const { kind, indistinguishable } = kindForEvent(channel.code, ev.summary);
      if (ev.status === 'CANCELLED') {
        // Honour an explicit CANCELLED status: release without counting as seen.
        seenUids.delete(ev.uid);
        continue;
      }
      for (const roomId of targetRoomIds) {
        const existing = await db
          .prepare(
            'SELECT * FROM channel_blocks WHERE property_id = ? AND channel_listing_id = ? AND external_uid = ? AND room_id = ?'
          )
          .get(propertyId, listingId, ev.uid, roomId) as
          | { id: number; start_date: string; end_date: string; kind: string; status: string }
          | undefined;
        if (!existing) {
          const blockId = Number(
            (await db.prepare(
              `INSERT INTO channel_blocks (property_id, channel_listing_id, external_uid, room_id, start_date, end_date, kind, indistinguishable, summary, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`
            ).run(propertyId, listingId, ev.uid, roomId, ev.start, ev.end, kind, indistinguishable, ev.summary.slice(0, 200))).lastInsertRowid
          );
          eventsNew += 1;
          conflictsNew += (await detectConflictsForBlock(db, propertyId, blockId)).length;
        } else if (existing.start_date !== ev.start || existing.end_date !== ev.end || existing.kind !== kind) {
          await db.prepare(
            `UPDATE channel_blocks SET start_date = ?, end_date = ?, kind = ?, summary = ?, last_seen_at = ?,
               status = CASE WHEN status = 'RELEASED' THEN 'ACTIVE' ELSE status END WHERE id = ?`
          ).run(ev.start, ev.end, kind, ev.summary.slice(0, 200), nowSql(), existing.id);
          eventsUpdated += 1;
          if (existing.status !== 'RELEASED') conflictsNew += (await detectConflictsForBlock(db, propertyId, existing.id)).length;
        } else {
          await db.prepare("UPDATE channel_blocks SET last_seen_at = ? WHERE id = ?").run(nowSql(), existing.id);
        }
      }
    }
    // Snapshot diff: ACTIVE/CONFLICT blocks absent from this SUCCESSFUL fetch are released.
    // A failed fetch never reaches this code — that is the whole point.
    const stored = await db
      .prepare(
        "SELECT id, external_uid FROM channel_blocks WHERE property_id = ? AND channel_listing_id = ? AND status IN ('ACTIVE','CONFLICT')"
      )
      .all(propertyId, listingId) as Array<{ id: number; external_uid: string }>;
    let eventsReleased = 0;
    for (const row of stored) {
      if (!seenUids.has(row.external_uid)) {
        await db.prepare(
          "UPDATE channel_blocks SET status = 'RELEASED', released_at = ?, release_reason = 'REMOVED_FROM_FEED' WHERE id = ?"
        ).run(nowSql(), row.id);
        eventsReleased += 1;
      }
    }
    const status: 'SUCCESS' | 'PARTIAL' = parsed.skipped > 0 || parsed.notes.length > 0 ? 'PARTIAL' : 'SUCCESS';
    await db.prepare(
      `UPDATE channel_sync_runs SET finished_at = ?, status = ?, http_status = ?, events_seen = ?, events_new = ?,
         events_updated = ?, events_released = ?, conflicts_new = ?, error_text = ? WHERE id = ?`
    ).run(nowSql(), status, httpStatus, parsed.events.length, eventsNew, eventsUpdated, eventsReleased, conflictsNew, parsed.notes.join(' | ').slice(0, 500), runId);
    await db.prepare("UPDATE channel_listings SET last_import_at = ?, last_import_status = 'OK', last_error = '' WHERE id = ?").run(nowSql(), listingId);
    return {
      runId,
      status,
      eventsSeen: parsed.events.length,
      eventsNew,
      eventsUpdated,
      eventsReleased,
      conflictsNew,
      skipped: parsed.skipped,
      notes: parsed.notes
    };
  });
  return result;
}

// ─── Export (Kelany → channel, Kelany-origin stays only) ───────────────────

function foldIcalLine(line: string): string {
  // Fold at 75 octets (ASCII here, so 75 chars is safe).
  if (line.length <= 75) return line;
  const chunks: string[] = [];
  for (let i = 0; i < line.length; i += 75) chunks.push(line.slice(i, i + 75));
  return chunks.join('\r\n ');
}

function dtstampFrom(updatedAt: string | null): string {
  const raw = (updatedAt || '').trim();
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (m) return `${m[1]}${m[2]}${m[3]}T${m[4]}${m[5]}${m[6]}Z`;
  const now = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}T${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}Z`;
}

export async function buildExportIcal(db: Db, propertyId: number, listingId: number): Promise<string | null> {
  const listing = await db.prepare('SELECT * FROM channel_listings WHERE id = ? AND property_id = ?').get(listingId, propertyId) as
    | { id: number; room_id: number | null; suite_id: number | null }
    | undefined;
  if (!listing) return null;
  let roomIds: number[] = [];
  if (listing.suite_id) {
    roomIds = (await db.prepare('SELECT room_id FROM suite_rooms WHERE property_id = ? AND suite_id = ?').all(propertyId, listing.suite_id) as Array<{ room_id: number }>).map((r) => r.room_id);
  } else if (listing.room_id) {
    roomIds = [listing.room_id];
  }
  if (roomIds.length === 0) return null;
  const placeholders = roomIds.map(() => '?').join(',');
  // Echo rule: ONLY Kelany-origin stays. Imported channel_blocks are never re-exported.
  const stays = await db
    .prepare(
      `SELECT s.id, s.stay_number, s.check_in_date, s.check_out_date, s.updated_at, b.booking_number
       FROM stays s JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND s.room_id IN (${placeholders})
         AND s.status IN ('CONFIRMED','TENTATIVE','CHECKED_IN')
       ORDER BY s.check_in_date ASC`
    )
    .all(propertyId, ...roomIds) as Array<{ id: number; stay_number: string; check_in_date: string; check_out_date: string; updated_at: string; booking_number: string }>;
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Kelany//Hotel PMS//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH'
  ];
  for (const st of stays) {
    lines.push(
      foldIcalLine('BEGIN:VEVENT'),
      foldIcalLine(`UID:stay-${st.id}@kelany`),
      foldIcalLine(`DTSTAMP:${dtstampFrom(st.updated_at)}`),
      foldIcalLine(`DTSTART;VALUE=DATE:${st.check_in_date.replace(/-/g, '')}`),
      foldIcalLine(`DTEND;VALUE=DATE:${st.check_out_date.replace(/-/g, '')}`),
      foldIcalLine('SUMMARY:Booked'),
      foldIcalLine(`DESCRIPTION:Kelany booking ${st.booking_number}`),
      foldIcalLine('STATUS:CONFIRMED'),
      foldIcalLine('END:VEVENT')
    );
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

// ─── Availability hook data (used by reservationService via SQL) ────────────

/** Active channel blocks overlapping [checkIn, checkOut) on a room (suite-expanded by the caller). */
export async function findBlockingBlock(db: Db, propertyId: number, roomId: number, checkIn: string, checkOut: string): Promise<{ id: number; channelName: string; channelCode: string; startDate: string; endDate: string } | null> {
  const row = await db
    .prepare(
      `SELECT cb.id, cb.start_date, cb.end_date, c.code AS channel_code, c.name_ar AS channel_name
       FROM channel_blocks cb
       JOIN channel_listings cl ON cl.id = cb.channel_listing_id
       JOIN channels c ON c.id = cl.channel_id
       WHERE cb.property_id = ? AND cb.room_id = ? AND cb.status IN ('ACTIVE','CONFLICT')
         AND cb.start_date < ? AND cb.end_date > ?
       ORDER BY cb.start_date ASC LIMIT 1`
    )
    .get(propertyId, roomId, checkOut, checkIn) as
    | { id: number; start_date: string; end_date: string; channel_code: string; channel_name: string }
    | undefined;
  if (!row) return null;
  return { id: row.id, channelName: row.channel_name, channelCode: row.channel_code, startDate: row.start_date, endDate: row.end_date };
}

// ─── Settlements ───────────────────────────────────────────────────────────

export interface StayChannelMoney {
  stayId: number;
  bookingId: number;
  bookingNumber: string;
  roomNumber: string;
  checkIn: string;
  checkOut: string;
  gross: number;
  commissionRate: number;
  commission: number;
  net: number;
  currency: string;
}

export async function stayChannelMoney(db: Db, propertyId: number, stayId: number): Promise<StayChannelMoney | null> {
  const row = await db
    .prepare(
      `SELECT s.id AS stay_id, s.booking_id, b.booking_number, r.room_number, s.check_in_date, s.check_out_date,
              s.channel_gross, s.channel_commission, s.channel_commission_rate, s.channel_net_receivable,
              s.subtotal_room, s.half_day_amount, s.collection_mode, s.extension_of_stay_id, b.currency, b.channel_id
       FROM stays s JOIN bookings b ON b.id = s.booking_id JOIN rooms r ON r.id = s.room_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId) as
    | {
        stay_id: number; booking_id: number; booking_number: string; room_number: string;
        check_in_date: string; check_out_date: string; channel_gross: number; channel_commission: number;
        channel_commission_rate: number; channel_net_receivable: number; subtotal_room: number;
        half_day_amount: number; collection_mode: string; extension_of_stay_id: number | null; currency: string; channel_id: number | null;
      }
    | undefined;
  if (!row || !row.channel_id || row.collection_mode !== 'CHANNEL_COLLECTED' || row.extension_of_stay_id) return null;
  const channel = await getChannelById(db, propertyId, row.channel_id);
  if (!channel) return null;
  const gross = row.channel_gross > 0 ? row.channel_gross : roundMoney(row.subtotal_room + (row.half_day_amount || 0));
  const rate = row.channel_commission_rate > 0 ? row.channel_commission_rate : channel.commission_rate;
  const money = computeChannelMoney(gross, rate);
  return {
    stayId: row.stay_id,
    bookingId: row.booking_id,
    bookingNumber: row.booking_number,
    roomNumber: row.room_number,
    checkIn: row.check_in_date,
    checkOut: row.check_out_date,
    gross: money.gross,
    commissionRate: rate,
    commission: row.channel_commission > 0 ? row.channel_commission : money.commission,
    net: row.channel_net_receivable > 0 ? row.channel_net_receivable : money.net,
    currency: row.currency
  };
}

async function refreshSettlement(db: Db, propertyId: number, settlementId: number): Promise<void> {
  const lines = await db.prepare('SELECT * FROM channel_settlement_lines WHERE settlement_id = ? AND property_id = ?').all(settlementId, propertyId) as Array<{
    net_expected: number; received: number;
  }>;
  const gross = roundMoney((await db.prepare('SELECT COALESCE(SUM(gross),0) AS t FROM channel_settlement_lines WHERE settlement_id = ?').get(settlementId) as { t: number }).t);
  const commission = roundMoney((await db.prepare('SELECT COALESCE(SUM(commission),0) AS t FROM channel_settlement_lines WHERE settlement_id = ?').get(settlementId) as { t: number }).t);
  const net = roundMoney((await db.prepare('SELECT COALESCE(SUM(net_expected),0) AS t FROM channel_settlement_lines WHERE settlement_id = ?').get(settlementId) as { t: number }).t);
  const received = roundMoney((await db.prepare('SELECT COALESCE(SUM(received),0) AS t FROM channel_settlement_lines WHERE settlement_id = ?').get(settlementId) as { t: number }).t);
  const variance = roundMoney(net - received);
  let status = 'DRAFT';
  if (received <= 0) status = 'ISSUED';
  else if (received < net) status = 'PARTIALLY_RECEIVED';
  else if (Math.abs(variance) <= 0.005) status = 'SETTLED';
  else status = 'VARIANCE_OPEN'; // over-received
  void lines;
  await db.prepare(
    `UPDATE channel_settlements SET gross_total = ?, commission_total = ?, net_expected = ?, received_total = ?, variance = ?, status = ? WHERE id = ?`
  ).run(gross, commission, net, received, variance, status, settlementId);
}

async function upsertLine(db: Db, propertyId: number, settlementId: number, money: StayChannelMoney): Promise<void> {
  const existing = await db.prepare('SELECT id, received FROM channel_settlement_lines WHERE settlement_id = ? AND stay_id = ?').get(settlementId, money.stayId) as { id: number; received: number } | undefined;
  if (existing) {
    const received = roundMoney(existing.received);
    const variance = roundMoney(money.net - received);
    const status = received <= 0 ? 'EXPECTED' : received < money.net ? 'PARTIAL' : Math.abs(variance) <= 0.005 ? 'RECEIVED' : 'VARIANCE';
    await db.prepare(
      `UPDATE channel_settlement_lines SET gross = ?, commission_rate = ?, commission = ?, net_expected = ?, variance = ?, status = ? WHERE id = ?`
    ).run(money.gross, money.commissionRate, money.commission, money.net, variance, status, existing.id);
  } else {
    await db.prepare(
      `INSERT INTO channel_settlement_lines (property_id, settlement_id, stay_id, booking_id, gross, commission_rate, commission, net_expected, received, variance, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'EXPECTED')`
    ).run(propertyId, settlementId, money.stayId, money.bookingId, money.gross, money.commissionRate, money.commission, money.net, money.net);
  }
}

/** Monthly Booking.com statement for a check-out month (YYYY-MM). Rebuilds lines from checked-out channel stays. */
export async function generateMonthlySettlement(db: Db, propertyId: number, channelId: number, periodMonth: string): Promise<number> {
  return await withTransaction(async () => {
    const db = getDb();
    const channel = await getChannelById(db, propertyId, channelId);
    if (!channel) throw new ChannelError('CHANNEL_NOT_FOUND', 'القناة غير موجودة', 404);
    if ((channel as {settlement_mode?:string}).settlement_mode !== 'MONTHLY') throw new ChannelError('SETTLEMENT_MODE_MISMATCH', 'هذه القناة لا تُسوّى شهريًا — التسوية لكل حجز على حدة', 409);
    let settlement = await db.prepare('SELECT id FROM channel_settlements WHERE property_id = ? AND channel_id = ? AND period_month = ? AND stay_id IS NULL').get(propertyId, channelId, periodMonth) as { id: number } | undefined;
    if (!settlement) {
      settlement = {
        id: Number(
          (await db.prepare(
            `INSERT INTO channel_settlements (property_id, channel_id, period_month, status, issued_at) VALUES (?, ?, ?, 'DRAFT', ?)`
          ).run(propertyId, channelId, periodMonth, nowSql())).lastInsertRowid
        )
      };
    }
    // check_out_date is a 'YYYY-MM-DD' date: month = half-open range on it.
    const [settleYear, settleMonth] = periodMonth.split('-').map(Number);
    const nextMonthStart =
      settleMonth === 12 ? `${settleYear + 1}-01-01` : `${settleYear}-${String(settleMonth + 1).padStart(2, '0')}-01`;
    const stays = await db
      .prepare(
        `SELECT s.id FROM stays s JOIN bookings b ON b.id = s.booking_id
         WHERE s.property_id = ? AND b.channel_id = ? AND s.collection_mode = 'CHANNEL_COLLECTED'
           AND s.extension_of_stay_id IS NULL AND s.status = 'CHECKED_OUT'
           AND s.check_out_date >= ? AND s.check_out_date < ?
         ORDER BY s.check_out_date ASC, s.id ASC`
      )
      .all(propertyId, channelId, periodMonth + '-01', nextMonthStart) as Array<{ id: number }>;
    for (const st of stays) {
      const money = await stayChannelMoney(db, propertyId, st.id);
      if (money) await upsertLine(db, propertyId, settlement.id, money);
    }
    await refreshSettlement(db, propertyId, settlement.id);
    return settlement.id;
  });
}

/** Per-reservation (Airbnb) settlement: one degenerate one-line statement per stay. */
export async function generatePerReservationSettlement(db: Db, propertyId: number, stayId: number): Promise<number> {
  return await withTransaction(async () => {
    const db = getDb();
    const money = await stayChannelMoney(db, propertyId, stayId);
    if (!money) throw new ChannelError('NOT_CHANNEL_STAY', 'هذه الإقامة ليست تحصيلًا من قناة — لا تسوية قناة عليها', 400);
    const stay = await db.prepare('SELECT check_out_date, status FROM stays WHERE id = ?').get(stayId) as { check_out_date: string; status: string };
    if (stay.status !== 'CHECKED_OUT' && stay.status !== 'CHECKED_IN') {
      throw new ChannelError('STAY_NOT_CONSUMED', 'تُنشأ تسوية القناة بعد تسجيل الوصول', 409);
    }
    const periodMonth = String(stay.check_out_date).slice(0, 7);
    const channelId = (await db.prepare('SELECT channel_id FROM bookings WHERE id = ?').get(money.bookingId) as { channel_id: number }).channel_id;
    const ch = await getChannelById(db, propertyId, channelId);
    if (!ch || (ch as {settlement_mode?:string}).settlement_mode !== 'PER_RESERVATION') throw new ChannelError('SETTLEMENT_MODE_MISMATCH', 'هذه القناة تُسوّى شهريًا — لا تسوية لكل حجز', 409);
    let settlement = await db.prepare('SELECT id FROM channel_settlements WHERE property_id = ? AND channel_id = ? AND stay_id = ?').get(propertyId, channelId, stayId) as { id: number } | undefined;
    if (!settlement) {
      settlement = {
        id: Number(
          (await db.prepare(
            `INSERT INTO channel_settlements (property_id, channel_id, period_month, stay_id, status, issued_at) VALUES (?, ?, ?, ?, 'DRAFT', ?)`
          ).run(propertyId, channelId, periodMonth, stayId, nowSql())).lastInsertRowid
        )
      };
    }
    await upsertLine(db, propertyId, settlement.id, money);
    await refreshSettlement(db, propertyId, settlement.id);
    return settlement.id;
  });
}

export async function recordPayout(
  db: Db,
  propertyId: number,
  params: {
    channelId: number;
    settlementId: number;
    amount: unknown;
    currency: string;
    fxRate?: unknown;
    reference: string;
    receivedDate: string;
    containerId: number;
    userId: number;
    note?: string;
  }
): Promise<{ payoutId: number; allocated: number; settlementStatus: string; variance: number }> {
  const amount = parseStrictMoney(params.amount);
  if (amount === null) throw new ChannelError('INVALID_AMOUNT', 'مبلغ دفعة القناة يجب أن يكون رقمًا عاديًا أكبر من صفر وبالقرش بالضبط', 400);
  if (!params.reference || !String(params.reference).trim()) throw new ChannelError('REFERENCE_REQUIRED', 'مرجع دفعة القناة مطلوب — أدخل رقم التحويل', 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(params.receivedDate)) throw new ChannelError('INVALID_DATE', 'تاريخ استلام الدفعة غير صالح', 400);
  const channel = await getChannelById(db, propertyId, params.channelId);
  if (!channel) throw new ChannelError('CHANNEL_NOT_FOUND', 'القناة غير موجودة', 404);
  const settlement = await db.prepare('SELECT * FROM channel_settlements WHERE id = ? AND property_id = ? AND channel_id = ?').get(params.settlementId, propertyId, params.channelId) as
    | { id: number; net_expected: number; received_total: number; status: string }
    | undefined;
  if (!settlement) throw new ChannelError('SETTLEMENT_NOT_FOUND', 'تسوية القناة غير موجودة', 404);
  const container = await getContainerOrThrow(db, propertyId, params.containerId);
  await assertContainerCurrency(db, propertyId, container, params.currency);
  // Booking currency of the settlement lines (all lines share the booking currency in practice).
  const bookingCurrencyRow = await db
    .prepare(
      `SELECT b.currency FROM channel_settlement_lines l JOIN bookings b ON b.id = l.booking_id WHERE l.settlement_id = ? LIMIT 1`
    )
    .get(params.settlementId) as { currency: string } | undefined;
  const bookingCurrency = bookingCurrencyRow?.currency || await getBaseCurrency(db, propertyId);
  let amountBookingCurrency: number;
  const fxRateStored = params.fxRate === undefined || params.fxRate === null || params.fxRate === '' ? null : parseStrictRate(params.fxRate);
  if (params.fxRate !== undefined && params.fxRate !== null && params.fxRate !== '' && fxRateStored === null) {
    throw new ChannelError('FX_RATE_REQUIRED', 'سعر الصرف يجب أن يكون رقمًا عاديًا موجبًا', 400);
  }
  if (String(params.currency).toUpperCase() === bookingCurrency.toUpperCase()) {
    amountBookingCurrency = amount;
  } else {
    const fxRate = parseStrictRate(params.fxRate);
    if (fxRate === null) throw new ChannelError('FX_RATE_REQUIRED', 'يلزم سعر صرف صحيح (رقم عادي موجب) لتحويل دفعة القناة لعملة الحجز', 400);
    amountBookingCurrency = roundMoney(amount * fxRate);
  }

  const openDiff = roundMoney(Number(settlement.net_expected||0) - Number(settlement.received_total||0));
  if (amountBookingCurrency > openDiff + 0.01) throw new ChannelError('PAYOUT_EXCEEDS_OPEN', `دفعة القناة أكبر من الفرق المفتوح على التسوية (${Math.max(0,openDiff)} ${bookingCurrency}) — لا تسجل أكثر من المستحق`, 409);
  const dupPayout = await db.prepare(`SELECT id FROM channel_payouts WHERE property_id=? AND channel_id=? AND LOWER(TRIM(reference))=LOWER(TRIM(?))`).get(propertyId, params.channelId, String(params.reference).trim());
  if (dupPayout) throw new ChannelError('DUPLICATE_REFERENCE', 'مرجع دفعة القناة مسجل بالفعل — لا تكرر الدفعة', 409);
  return await withTransaction(async () => {
    const db = getDb();
    const dup2 = await db.prepare(`SELECT id FROM channel_payouts WHERE property_id=? AND channel_id=? AND LOWER(TRIM(reference))=LOWER(TRIM(?))`).get(propertyId, params.channelId, String(params.reference).trim());
    if (dup2) throw new ChannelError('DUPLICATE_REFERENCE', 'مرجع دفعة القناة مسجل بالفعل — لا تكرر الدفعة', 409);
    const fresh = await db.prepare('SELECT net_expected, received_total FROM channel_settlements WHERE id=?').get(params.settlementId) as {net_expected:number;received_total:number};
    if (amountBookingCurrency > roundMoney(fresh.net_expected-fresh.received_total) + 0.01) throw new ChannelError('PAYOUT_EXCEEDS_OPEN', 'دفعة القناة أكبر من الفرق المفتوح على التسوية', 409);
    const payoutId = Number(
      (await db.prepare(
        `INSERT INTO channel_payouts (property_id, channel_id, settlement_id, amount, currency, amount_booking_currency, fx_rate, reference, received_date, container_id, recorded_by, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        propertyId, params.channelId, params.settlementId, amount, String(params.currency).toUpperCase(),
        amountBookingCurrency, fxRateStored, String(params.reference).trim(), params.receivedDate,
        params.containerId, params.userId, params.note || ''
      )).lastInsertRowid
    );
    // FIFO allocation by check-out date across open lines.
    let remaining = amountBookingCurrency;
    const lines = await db
      .prepare(
        `SELECT l.id, l.net_expected, l.received, s.check_out_date FROM channel_settlement_lines l
         JOIN stays s ON s.id = l.stay_id WHERE l.settlement_id = ? ORDER BY s.check_out_date ASC, l.id ASC`
      )
      .all(params.settlementId) as Array<{ id: number; net_expected: number; received: number; check_out_date: string }>;
    for (const line of lines) {
      if (remaining <= 0) break;
      const open = roundMoney(line.net_expected - line.received);
      if (open <= 0) continue;
      const alloc = roundMoney(Math.min(open, remaining));
      await db.prepare('INSERT INTO channel_payout_allocations (payout_id, settlement_line_id, amount) VALUES (?, ?, ?)').run(payoutId, line.id, alloc);
      const received = roundMoney(line.received + alloc);
      const variance = roundMoney(line.net_expected - received);
      const status = received <= 0 ? 'EXPECTED' : received < line.net_expected ? 'PARTIAL' : Math.abs(variance) <= 0.005 ? 'RECEIVED' : 'VARIANCE';
      await db.prepare('UPDATE channel_settlement_lines SET received = ?, variance = ?, status = ? WHERE id = ?').run(received, variance, status, line.id);
      remaining = roundMoney(remaining - alloc);
    }
    const over = remaining; // overpayment: recorded on the payout, never as revenue; stays visible as negative variance.
    void over;
    await refreshSettlement(db, propertyId, params.settlementId);
    const after = await db.prepare('SELECT status, variance FROM channel_settlements WHERE id = ?').get(params.settlementId) as { status: string; variance: number };
    // GL: Dr receiving container / Cr channel receivable. A payout is a receipt, NEVER revenue.
    const je = await postJournalEntry(db, {
      propertyId,
      entryDate: params.receivedDate,
      sourceModule: 'CHANNELS',
      sourceId: payoutId,
      referenceNumber: String(params.reference).trim(),
      description: `تحصيل دفعة ${channel.name_ar} — مرجع ${String(params.reference).trim()}`,
      createdBy: params.userId,
      lines: [
        { accountId: container.account_id, debit: amountBookingCurrency, credit: 0, description: `استلام دفعة ${channel.name_ar}` },
        { accountId: await getAccountIdByRole(db, propertyId, channelArRole(channel.code)), debit: 0, credit: amountBookingCurrency, description: `تسوية مستحق ${channel.name_ar}` }
      ]
    });
    await applyContainerDelta(db, propertyId, container, amount, {
      txType: 'DEPOSIT',
      boxTxType: 'RECEIPT',
      description: `دفعة ${channel.name_ar} — ${String(params.reference).trim()}`,
      journalEntryId: je.id,
      fxRate: fxRateStored,
      amountConverted: amountBookingCurrency,
      referenceType: 'CHANNEL_PAYOUT',
      referenceId: String(payoutId),
      userId: params.userId
    });
    await emitNotification(db, {
      propertyId,
      type: 'SYSTEM',
      severity: 'success',
      audience: { roleCodes: ['HOTEL_MANAGER', 'ACCOUNTANT'] },
      titleAr: `تم استلام دفعة ${channel.name_ar}`,
      titleEn: `${channel.name_en} payout received`,
      bodyAr: `تم تسجيل دفعة ${amount} ${params.currency} (مرجع ${String(params.reference).trim()}) — المتبقي على التسوية ${roundMoney(after.variance)} ${bookingCurrency}.`,
      bodyEn: `Payout ${amount} ${params.currency} recorded (ref ${String(params.reference).trim()}) — settlement variance ${roundMoney(after.variance)} ${bookingCurrency}.`,
      linkRoute: '/channels',
      entityType: 'CHANNEL_SETTLEMENT',
      entityId: params.settlementId,
      data: { payoutId, settlementId: params.settlementId, amount, variance: after.variance }
    });
    return { payoutId, allocated: roundMoney(amountBookingCurrency - remaining), settlementStatus: after.status, variance: after.variance };
  });
}

/** Manager-only variance write-off: Dr 5290 / Cr channel receivable, lines reduced FIFO. Never silent. */
export async function writeOffVariance(
  db: Db,
  propertyId: number,
  params: { settlementId: number; amount: unknown; reason: string; userId: number; username: string }
): Promise<{ variance: number; status: string }> {
  const amount = parseStrictMoney(params.amount);
  if (amount === null) throw new ChannelError('INVALID_AMOUNT', 'مبلغ شطب الفرق يجب أن يكون رقمًا عاديًا أكبر من صفر وبالقرش بالضبط', 400);
  if (!params.reason || params.reason.trim().length < 3) throw new ChannelError('REASON_REQUIRED', 'سبب شطب فرق التسوية مطلوب', 400);
  return await withTransaction(async () => {
    const db = getDb();
    const settlement = await db.prepare('SELECT * FROM channel_settlements WHERE id = ? AND property_id = ?').get(params.settlementId, propertyId) as
      | { id: number; channel_id: number; variance: number; net_expected: number }
      | undefined;
    if (!settlement) throw new ChannelError('SETTLEMENT_NOT_FOUND', 'تسوية القناة غير موجودة', 404);
    if (amount > roundMoney(settlement.variance) + 0.005) throw new ChannelError('WRITE_OFF_TOO_LARGE', 'لا يمكن شطب مبلغ أكبر من الفرق المفتوح', 409);
    const channel = (await getChannelById(db, propertyId, settlement.channel_id))!;
    await postJournalEntry(db, {
      propertyId,
      entryDate: formatDateISO(),
      sourceModule: 'CHANNELS',
      sourceId: settlement.id,
      referenceNumber: `WO-${settlement.id}`,
      description: `شطب فرق تسوية ${channel.name_ar}: ${params.reason}`,
      createdBy: params.userId,
      lines: [
        { accountId: await getAccountIdByRole(db, propertyId, 'EXP_CHANNEL_VARIANCE'), debit: amount, credit: 0, description: `شطب فرق تسوية: ${params.reason}`, costCenterId: await getCostCenterIdByCode(db, propertyId, 'CC-ROOMS') },
        { accountId: await getAccountIdByRole(db, propertyId, channelArRole(channel.code)), debit: 0, credit: amount, description: `شطب مستحق ${channel.name_ar}` }
      ]
    });
    let remaining = amount;
    const lines = await db
      .prepare(
        `SELECT l.id, l.net_expected, l.received FROM channel_settlement_lines l JOIN stays s ON s.id = l.stay_id
         WHERE l.settlement_id = ? ORDER BY s.check_out_date ASC, l.id ASC`
      )
      .all(params.settlementId) as Array<{ id: number; net_expected: number; received: number }>;
    for (const line of lines) {
      if (remaining <= 0) break;
      const open = roundMoney(line.net_expected - line.received);
      if (open <= 0) continue;
      const cut = roundMoney(Math.min(open, remaining));
      const net = roundMoney(line.net_expected - cut);
      const variance = roundMoney(net - line.received);
      const status = line.received <= 0 ? 'EXPECTED' : line.received < net ? 'PARTIAL' : Math.abs(variance) <= 0.005 ? 'RECEIVED' : 'VARIANCE';
      await db.prepare('UPDATE channel_settlement_lines SET net_expected = ?, variance = ?, status = ? WHERE id = ?').run(net, variance, status, line.id);
      remaining = roundMoney(remaining - cut);
    }
    await refreshSettlement(db, propertyId, params.settlementId);
    const after = await db.prepare('SELECT status, variance FROM channel_settlements WHERE id = ?').get(params.settlementId) as { status: string; variance: number };
    return { variance: after.variance, status: after.status };
  });
}

// ─── The hard rule: no collect before receipt (channel-collected only) ─────

export async function getChannelOutstanding(db: Db, propertyId: number, bookingId: number): Promise<{ outstanding: number; channelName: string; currency: string }> {
  const rows = await db
    .prepare(
      `SELECT s.id AS stay_id, s.channel_net_receivable, b.currency, c.name_ar AS channel_name
       FROM stays s JOIN bookings b ON b.id = s.booking_id LEFT JOIN channels c ON c.id = b.channel_id
       WHERE s.booking_id = ? AND s.property_id = ? AND s.collection_mode = 'CHANNEL_COLLECTED'
         AND s.extension_of_stay_id IS NULL AND b.channel_id IS NOT NULL AND s.status NOT IN ('CANCELLED','NO_SHOW')`
    )
    .all(bookingId, propertyId) as Array<{ stay_id: number; channel_net_receivable: number; currency: string; channel_name: string }>;
  let outstanding = 0;
  let channelName = '';
  let currency = 'EGP';
  for (const r of rows) {
    currency = r.currency || currency;
    channelName = r.channel_name || channelName;
    const received = (await db.prepare('SELECT COALESCE(SUM(received),0) AS t FROM channel_settlement_lines WHERE stay_id = ?').get(r.stay_id) as { t: number }).t;
    outstanding = roundMoney(outstanding + Math.max(0, roundMoney(r.channel_net_receivable - received)));
  }
  return { outstanding, channelName, currency };
}

/** Throws 409 CHANNEL_PAYOUT_NOT_RECEIVED while any channel-collected money is unreceived. */
export async function assertChannelCollected(db: Db, propertyId: number, bookingId: number): Promise<{ settled: boolean; outstanding: number }> {
  const { outstanding, channelName, currency } = await getChannelOutstanding(db, propertyId, bookingId);
  if (outstanding > 0.005) {
    throw new ChannelError(
      'CHANNEL_PAYOUT_NOT_RECEIVED',
      `لا يمكن تحصيل هذا الحجز — مستحق من ${channelName || 'القناة'} ${outstanding} ${currency} لم يصل بعد. التحصيل يتم فقط بعد تسجيل دفعة القناة.`,
      409
    );
  }
  return { settled: true, outstanding: 0 };
}

// ─── Manual block release / conflict resolution ────────────────────────────

export async function releaseBlockManually(db: Db, propertyId: number, blockId: number, userId: number, reason: string): Promise<void> {
  if (!reason || reason.trim().length < 3) throw new ChannelError('REASON_REQUIRED', 'A reason is required to release a block manually', 400);
  const row = await db.prepare("UPDATE channel_blocks SET status = 'RELEASED', released_at = ?, release_reason = 'MANUAL', released_by = ? WHERE id = ? AND property_id = ? AND status IN ('ACTIVE','CONFLICT')").run(nowSql(), userId, blockId, propertyId);
  if (row.changes === 0) throw new ChannelError('BLOCK_NOT_FOUND', 'Block not found or already released', 404);
}

export async function resolveConflict(
  db: Db,
  propertyId: number,
  conflictId: number,
  userId: number,
  resolution: 'KEEP_KELANY' | 'CANCEL_KELANY' | 'MOVED',
  note: string
): Promise<void> {
  const status = resolution === 'KEEP_KELANY' ? 'RESOLVED_KEEP_KELANY' : resolution === 'CANCEL_KELANY' ? 'RESOLVED_CANCEL_KELANY' : 'RESOLVED_MOVED';
  const row = await db.prepare(
    "UPDATE channel_conflicts SET status = ?, resolved_by = ?, resolved_at = ?, resolution_note = ? WHERE id = ? AND property_id = ? AND status = 'OPEN'"
  ).run(status, userId, nowSql(), note || '', conflictId, propertyId);
  if (row.changes === 0) throw new ChannelError('CONFLICT_NOT_FOUND', 'Conflict not found or already resolved', 404);
}
