import { Router, type Request, type Response } from 'express';
import { getDb, withTransaction } from '../db/database.ts';
import { requireAuth, requirePermission, type AuthedRequest } from '../middleware/auth.ts';
import { requireBusinessDayOpen } from '../services/dayLockService.ts';
import { ChannelError, assertChannelCollected, buildExportIcal, fetchFeedText, generateMonthlySettlement, generatePerReservationSettlement, getChannelById, getChannelOutstanding, importListingFeed, newExportToken, parseIcal, recordPayout, releaseBlockManually, resolveConflict, writeOffVariance } from '../services/channelService.ts';
import { getActiveCurrencies, getBaseCurrency } from '../services/fxService.ts';
import { parseStrictMoney } from '../utils/crypto.ts';
import { pageParams as parsePageParams } from '../utils/pagination.ts';

export const channelRouter = Router();

function handleChannelError(res: Response, err: unknown): void {
  if (err instanceof ChannelError) {
    res.status(err.statusCode).json({ error: err.code, message: err.message });
    return;
  }
  throw err;
}

function pageParams(req: Request): { limit: number; offset: number } {
  const { limit, offset } = parsePageParams(req.query as Record<string, unknown>, { defaultLimit: 20, maxLimit: 50 });
  return { limit, offset };
}

// ─── Public iCal export (the token IS the credential — no login) ───────────
// Rate-limited in memory: 60 requests/hour per token. QA 2026-12-28:
// the map itself is capped — it is keyed by an attacker-supplied URL
// segment on a public route, so unbounded distinct tokens (each up to
// the URL length limit) grew process memory forever. Overlong tokens
// are refused without being stored; at the cap, expired entries are
// pruned first, then the least-recently-used token is evicted.
export const EXPORT_HITS_MAX_TOKENS = 2000;
export const EXPORT_TOKEN_MAX_LENGTH = 128;
const exportHits = new Map<string, number[]>();

export function checkChannelExportRateLimit(
  token: string,
  now: number = Date.now(),
  maxTokens: number = EXPORT_HITS_MAX_TOKENS
): 'ok' | 'limited' | 'invalid' {
  if (!token || token.length > EXPORT_TOKEN_MAX_LENGTH) return 'invalid';
  const hits = (exportHits.get(token) || []).filter((t) => now - t < 3600_000);
  if (hits.length >= 60) {
    exportHits.delete(token);
    exportHits.set(token, hits);
    return 'limited';
  }
  hits.push(now);
  exportHits.delete(token); // refresh LRU position
  exportHits.set(token, hits);
  if (exportHits.size > maxTokens) {
    for (const [key, stamps] of exportHits) {
      if (exportHits.size <= maxTokens) break;
      if (key !== token && stamps.every((t) => now - t >= 3600_000)) exportHits.delete(key);
    }
    for (const key of exportHits.keys()) {
      if (exportHits.size <= maxTokens) break;
      if (key !== token) exportHits.delete(key); // oldest first (insertion order)
    }
  }
  return 'ok';
}

export function channelExportHitsSize(): number {
  return exportHits.size;
}

export function resetChannelExportHits(): void {
  exportHits.clear();
}

channelRouter.get('/channels/ical/:token.ics', async (req: Request, res: Response) => {
  const token = String(req.params.token || '');
  const verdict = checkChannelExportRateLimit(token);
  if (verdict === 'invalid') {
    res.status(404).json({ error: 'NOT_FOUND', message: 'رابط التقويم غير معروف' });
    return;
  }
  if (verdict === 'limited') {
    res.status(429).json({ error: 'RATE_LIMITED', message: 'طلبات كتير على رابط التقويم ده — حاول بعد شوية' });
    return;
  }
  const db = getDb();
  const listing = await db.prepare('SELECT id, property_id FROM channel_listings WHERE export_token = ? AND is_active = true').get(token) as
    | { id: number; property_id: number }
    | undefined;
  if (!listing) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Unknown export token' });
    return;
  }
  const ics = await buildExportIcal(db, listing.property_id, listing.id);
  if (ics === null) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Listing has no rooms' });
    return;
  }
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="kelany-${listing.id}.ics"`);
  res.send(ics);
});

// ─── Channels (settings) ───────────────────────────────────────────────────

channelRouter.get('/channels', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const channels = await db
    .prepare(
      `SELECT c.*, bs.code AS source_code, cc.name_ar AS payout_container_name_ar, cc.currency AS payout_container_currency,
              (SELECT COUNT(*) FROM channel_listings cl WHERE cl.channel_id = c.id AND cl.property_id = ?) AS listings_count
       FROM channels c
       LEFT JOIN booking_sources bs ON bs.id = c.booking_source_id
       LEFT JOIN cash_containers cc ON cc.id = c.payout_container_id
       WHERE c.property_id = ? ORDER BY c.id ASC`
    )
    .all(pid, pid);
  const rates = await db.prepare('SELECT * FROM channel_room_rates WHERE property_id = ? ORDER BY channel_id, room_type_id').all(pid);
  res.json({ channels, rates, baseCurrency: await getBaseCurrency(db, pid) });
});

channelRouter.patch('/channels/:id', requireAuth, requirePermission('admin.settings'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const b = req.body || {};
  const sets: string[] = [];
  const vals: Array<string | number | boolean | null> = [];
  if (b.commissionRate !== undefined) {
    // Strict (QA 2026-12-25): true/[15] used to coerce into a rate.
    const r = parseStrictMoney(b.commissionRate, { allowZero: true, max: 100 });
    if (r === null) { res.status(400).json({ error: 'INVALID_RATE', message: 'نسبة العمولة يجب أن تكون رقمًا بين 0 و 100' }); return; }
    sets.push('commission_rate = ?'); vals.push(r);
  }
  if (b.settlementMode !== undefined) {
    if (!['MONTHLY', 'PER_RESERVATION'].includes(String(b.settlementMode))) { res.status(400).json({ error: 'INVALID_MODE', message: 'settlementMode must be MONTHLY or PER_RESERVATION' }); return; }
    sets.push('settlement_mode = ?'); vals.push(String(b.settlementMode));
  }
  if (b.defaultCollectionMode !== undefined) {
    if (!['CHANNEL_COLLECTED', 'PROPERTY_COLLECTED'].includes(String(b.defaultCollectionMode))) { res.status(400).json({ error: 'INVALID_MODE', message: 'defaultCollectionMode is invalid' }); return; }
    sets.push('default_collection_mode = ?'); vals.push(String(b.defaultCollectionMode));
  }
  if (b.payoutContainerId !== undefined) {
    const cid = b.payoutContainerId ? Number(b.payoutContainerId) : null;
    if (cid) {
      const c = await db.prepare('SELECT id FROM cash_containers WHERE id = ? AND property_id = ?').get(cid, pid);
      if (!c) { res.status(404).json({ error: 'CONTAINER_NOT_FOUND', message: 'Payout container not found' }); return; }
    }
    sets.push('payout_container_id = ?'); vals.push(cid);
  }
  if (b.isActive !== undefined) { sets.push('is_active = ?'); vals.push(b.isActive ? true : false); }
  if (sets.length === 0) { res.status(400).json({ error: 'NO_CHANGES', message: 'Nothing to update' }); return; }
  const row = await db.prepare(`UPDATE channels SET ${sets.join(', ')} WHERE id = ? AND property_id = ?`).run(...vals, id, pid);
  if (row.changes === 0) { res.status(404).json({ error: 'NOT_FOUND', message: 'Channel not found' }); return; }
  res.json({ ok: true });
});

// ─── Channel room rates (per-channel pricing, §7.1) ───────────────────────

channelRouter.post('/channels/rates', requireAuth, requirePermission('admin.settings'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  const channelId = Number(b.channelId);
  const roomTypeId = Number(b.roomTypeId);
  // Strict (QA 2026-12-25): Infinity/1e12/sub-piastre/true rates and
  // unknown currencies / impossible validity dates were stored as-is
  // and later priced bookings.
  const rate = parseStrictMoney(b.nightlyRate, { allowZero: true, max: 1_000_000 });
  if (!channelId || !roomTypeId || rate === null) { res.status(400).json({ error: 'INVALID_RATE', message: 'سعر الليلة في القناة يجب أن يكون رقمًا صفرًا أو أكبر وبالقرش بالضبط' }); return; }
  const rateCurrency = String(b.currency || await getBaseCurrency(db, pid)).toUpperCase();
  if (!(await getActiveCurrencies(db, pid)).includes(rateCurrency)) {
    res.status(400).json({ error: 'INVALID_CURRENCY', message: `العملة ${rateCurrency} غير مفعّلة في إعدادات الفندق` }); return;
  }
  const isRealDate = (v: unknown): v is string => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  };
  if ((b.validFrom && !isRealDate(b.validFrom)) || (b.validTo && !isRealDate(b.validTo)) ||
      (b.validFrom && b.validTo && String(b.validFrom) > String(b.validTo))) {
    res.status(400).json({ error: 'INVALID_DATES', message: 'تواريخ صلاحية سعر القناة غير صحيحة — راجع البداية والنهاية' }); return;
  }
  const channel = await getChannelById(db, pid, channelId);
  if (!channel) { res.status(404).json({ error: 'CHANNEL_NOT_FOUND', message: 'Channel not found' }); return; }
  const roomType = await db.prepare('SELECT id FROM room_types WHERE id = ? AND property_id = ?').get(roomTypeId, pid);
  if (!roomType) { res.status(404).json({ error: 'ROOM_TYPE_NOT_FOUND', message: 'Room type not found' }); return; }
  const validFrom = b.validFrom ? String(b.validFrom) : null;
  const existing = await db.prepare(
    'SELECT id FROM channel_room_rates WHERE property_id = ? AND channel_id = ? AND room_type_id = ? AND (valid_from IS ? OR valid_from = ?)'
  ).get(pid, channelId, roomTypeId, validFrom, validFrom) as { id: number } | undefined;
  if (existing) {
    await db.prepare('UPDATE channel_room_rates SET nightly_rate = ?, currency = ?, valid_to = ?, is_active = true WHERE id = ?').run(
      rate, rateCurrency, b.validTo ? String(b.validTo) : null, existing.id
    );
    res.json({ ok: true, id: existing.id });
    return;
  }
  const r = await db.prepare(
    `INSERT INTO channel_room_rates (property_id, channel_id, room_type_id, nightly_rate, currency, valid_from, valid_to)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(pid, channelId, roomTypeId, rate, rateCurrency, validFrom, b.validTo ? String(b.validTo) : null);
  res.json({ ok: true, id: Number(r.lastInsertRowid) });
});

// ─── Listings (room ↔ channel mapping + feed URLs) ─────────────────────────

channelRouter.get('/channels/listings', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const listings = await db
    .prepare(
      `SELECT cl.*, c.code AS channel_code, c.name_ar AS channel_name_ar, c.name_en AS channel_name_en,
              r.room_number, su.name_ar AS suite_name_ar,
              (SELECT COUNT(*) FROM channel_blocks cb WHERE cb.channel_listing_id = cl.id AND cb.status IN ('ACTIVE','CONFLICT')) AS active_blocks
       FROM channel_listings cl
       JOIN channels c ON c.id = cl.channel_id
       LEFT JOIN rooms r ON r.id = cl.room_id
       LEFT JOIN suites su ON su.id = cl.suite_id
       WHERE cl.property_id = ? ORDER BY c.id ASC, COALESCE(r.room_number, su.name_ar) ASC`
    )
    .all(pid);
  const rooms = await db.prepare('SELECT id, room_number, room_type_id FROM rooms WHERE property_id = ? AND is_active = true ORDER BY room_number ASC').all(pid);
  const suites = await db.prepare('SELECT id, name_ar, name_en FROM suites WHERE property_id = ? AND is_active = true ORDER BY name_ar ASC').all(pid);
  const containers = await db.prepare('SELECT id, code, name_ar, currency FROM cash_containers WHERE property_id = ? AND is_active = true ORDER BY name_ar ASC').all(pid);
  res.json({ listings, rooms, suites, containers });
});

channelRouter.post('/channels/listings', requireAuth, requirePermission('admin.settings'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  const channelId = Number(b.channelId);
  const roomId = b.roomId ? Number(b.roomId) : null;
  const suiteId = b.suiteId ? Number(b.suiteId) : null;
  if (!channelId || (!roomId && !suiteId) || (roomId && suiteId)) {
    res.status(400).json({ error: 'INVALID_LISTING', message: 'A listing maps to exactly one room OR one suite' });
    return;
  }
  const channel = await getChannelById(db, pid, channelId);
  if (!channel) { res.status(404).json({ error: 'CHANNEL_NOT_FOUND', message: 'Channel not found' }); return; }
  if (roomId && !await db.prepare('SELECT id FROM rooms WHERE id = ? AND property_id = ?').get(roomId, pid)) {
    res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'Room not found' }); return;
  }
  if (suiteId && !await db.prepare('SELECT id FROM suites WHERE id = ? AND property_id = ?').get(suiteId, pid)) {
    res.status(404).json({ error: 'SUITE_NOT_FOUND', message: 'Suite not found' }); return;
  }
  const feedUrl = String(b.feedImportUrl || '').replace(/^webcal:\/\//i, 'https://');
  try {
    const r = await db.prepare(
      `INSERT INTO channel_listings (property_id, channel_id, room_id, suite_id, external_listing_id, external_listing_name, feed_import_url, export_token)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(pid, channelId, roomId, suiteId, String(b.externalListingId || ''), String(b.externalListingName || ''), feedUrl, newExportToken());
    res.status(201).json({ ok: true, id: Number(r.lastInsertRowid) });
  } catch (e) {
    res.status(409).json({ error: 'LISTING_EXISTS', message: 'This room/suite is already mapped to this channel' });
  }
});

channelRouter.patch('/channels/listings/:id', requireAuth, requirePermission('admin.settings'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const b = req.body || {};
  const sets: string[] = [];
  const vals: Array<string | number | boolean> = [];
  if (b.feedImportUrl !== undefined) {
    sets.push('feed_import_url = ?'); vals.push(String(b.feedImportUrl || '').replace(/^webcal:\/\//i, 'https://'));
  }
  if (b.externalListingId !== undefined) { sets.push('external_listing_id = ?'); vals.push(String(b.externalListingId || '')); }
  if (b.externalListingName !== undefined) { sets.push('external_listing_name = ?'); vals.push(String(b.externalListingName || '')); }
  if (b.isActive !== undefined) { sets.push('is_active = ?'); vals.push(b.isActive ? true : false); }
  if (b.rotateToken) { sets.push('export_token = ?'); vals.push(newExportToken()); }
  if (sets.length === 0) { res.status(400).json({ error: 'NO_CHANGES', message: 'Nothing to update' }); return; }
  const row = await db.prepare(`UPDATE channel_listings SET ${sets.join(', ')} WHERE id = ? AND property_id = ?`).run(...vals, id, pid);
  if (row.changes === 0) { res.status(404).json({ error: 'NOT_FOUND', message: 'Listing not found' }); return; }
  res.json({ ok: true });
});

// Test-fetch: one dry-run parse of the feed URL (or pasted text) — shows the
// event count without writing anything. The URL is never logged.
channelRouter.post('/channels/listings/:id/test-fetch', requireAuth, requirePermission('admin.settings'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const listing = await db.prepare('SELECT * FROM channel_listings WHERE id = ? AND property_id = ?').get(id, pid) as
    | { feed_import_url: string; channel_id: number }
    | undefined;
  if (!listing) { res.status(404).json({ error: 'NOT_FOUND', message: 'Listing not found' }); return; }
  const b = req.body || {};
  let text = typeof b.icsText === 'string' && b.icsText ? b.icsText : undefined;
  if (text === undefined) {
    const url = String(listing.feed_import_url || '').replace(/^webcal:\/\//i, 'https://');
    if (!url) { res.status(400).json({ error: 'NO_FEED_URL', message: 'No feed URL configured for this listing' }); return; }
    const fetched = await fetchFeedText(url);
    if (!fetched.ok) { res.status(502).json({ error: 'FETCH_FAILED', message: fetched.error || 'Fetch failed', httpStatus: fetched.httpStatus }); return; }
    text = fetched.text;
  }
  const channel = await getChannelById(db, pid, listing.channel_id);
  const parsed = parseIcal(text, channel?.code || 'AIRBNB');
  res.json({ valid: parsed.valid, eventsSeen: parsed.events.length, skipped: parsed.skipped, notes: parsed.notes, events: parsed.events.slice(0, 10) });
});

channelRouter.post('/channels/listings/:id/sync', requireAuth, requirePermission('frontdesk.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const b = req.body || {};
  try {
    const result = await importListingFeed(db, pid, id, {
      trigger: 'MANUAL',
      rawText: typeof b.icsText === 'string' && b.icsText ? b.icsText : undefined,
      userId: req.user!.id
    });
    res.json(result);
  } catch (e) {
    handleChannelError(res, e);
  }
});

channelRouter.post('/channels/sync-all', requireAuth, requirePermission('frontdesk.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const listings = await db.prepare('SELECT id FROM channel_listings WHERE property_id = ? AND is_active = true AND feed_import_url != ?').all(pid, '') as Array<{ id: number }>;
  const results: Array<{ listingId: number; status: string; eventsSeen?: number; error?: string }> = [];
  for (const l of listings) {
    try {
      const r = await importListingFeed(db, pid, l.id, { trigger: 'MANUAL', userId: req.user!.id });
      results.push({ listingId: l.id, status: r.status, eventsSeen: r.eventsSeen, error: r.error });
    } catch (e) {
      results.push({ listingId: l.id, status: 'FAILED', error: e instanceof Error ? e.message : 'Sync failed' });
    }
  }
  res.json({ results });
});

// ─── Blocks / conflicts / sync log ─────────────────────────────────────────

channelRouter.get('/channels/blocks', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { limit, offset } = pageParams(req);
  const status = req.query.status ? String(req.query.status) : '';
  const where = ['cb.property_id = ?'];
  const params: Array<string | number> = [pid];
  if (status) { where.push('cb.status = ?'); params.push(status); }
  if (req.query.roomId) { where.push('cb.room_id = ?'); params.push(Number(req.query.roomId)); }
  if (req.query.channelId) { where.push('cl.channel_id = ?'); params.push(Number(req.query.channelId)); }
  const total = (await db.prepare(`SELECT COUNT(*) AS cnt FROM channel_blocks cb JOIN channel_listings cl ON cl.id = cb.channel_listing_id WHERE ${where.join(' AND ')}`).get(...params) as { cnt: number }).cnt;
  const blocks = await db.prepare(
    `SELECT cb.*, c.code AS channel_code, c.name_ar AS channel_name_ar, r.room_number
     FROM channel_blocks cb
     JOIN channel_listings cl ON cl.id = cb.channel_listing_id
     JOIN channels c ON c.id = cl.channel_id
     JOIN rooms r ON r.id = cb.room_id
     WHERE ${where.join(' AND ')}
     ORDER BY cb.start_date DESC, cb.id DESC LIMIT ? OFFSET ?`
  ).all(...params, limit, offset);
  res.json({ blocks, total, page: Math.floor(offset / limit) + 1, pages: Math.max(1, Math.ceil(total / limit)) });
});

channelRouter.post('/channels/blocks/:id/release', requireAuth, requirePermission('admin.settings'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  try {
    await withTransaction(async () => { const db = getDb(); return await releaseBlockManually(db, pid, Number(req.params.id), req.user!.id, String((req.body || {}).reason || '')); });
    res.json({ ok: true });
  } catch (e) {
    handleChannelError(res, e);
  }
});

channelRouter.get('/channels/conflicts', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { limit, offset } = pageParams(req);
  const status = req.query.status ? String(req.query.status) : 'OPEN';
  const where = ['cf.property_id = ?'];
  const params: Array<string | number> = [pid];
  if (status && status !== 'ALL') { where.push('cf.status = ?'); params.push(status); }
  const total = (await db.prepare(`SELECT COUNT(*) AS cnt FROM channel_conflicts cf WHERE ${where.join(' AND ')}`).get(...params) as { cnt: number }).cnt;
  const conflicts = await db.prepare(
    `SELECT cf.*, cb.start_date AS block_start, cb.end_date AS block_end, cb.external_uid, c.code AS channel_code,
            c.name_ar AS channel_name_ar, r.room_number, bk.booking_number, s.check_in_date, s.check_out_date
     FROM channel_conflicts cf
     JOIN channel_blocks cb ON cb.id = cf.channel_block_id
     JOIN channel_listings cl ON cl.id = cb.channel_listing_id
     JOIN channels c ON c.id = cl.channel_id
     JOIN rooms r ON r.id = cf.room_id
     JOIN stays s ON s.id = cf.stay_id
     JOIN bookings bk ON bk.id = s.booking_id
     WHERE ${where.join(' AND ')}
     ORDER BY cf.detected_at DESC LIMIT ? OFFSET ?`
  ).all(...params, limit, offset);
  res.json({ conflicts, total, page: Math.floor(offset / limit) + 1, pages: Math.max(1, Math.ceil(total / limit)) });
});

channelRouter.post('/channels/conflicts/:id/resolve', requireAuth, requirePermission('admin.settings'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  if (!['KEEP_KELANY', 'CANCEL_KELANY', 'MOVED'].includes(String(b.resolution))) {
    res.status(400).json({ error: 'INVALID_RESOLUTION', message: 'resolution must be KEEP_KELANY, CANCEL_KELANY or MOVED' });
    return;
  }
  try {
    await withTransaction(async () => { const db = getDb(); return await resolveConflict(db, pid, Number(req.params.id), req.user!.id, String(b.resolution) as 'KEEP_KELANY' | 'CANCEL_KELANY' | 'MOVED', String(b.note || '')); });
    res.json({ ok: true });
  } catch (e) {
    handleChannelError(res, e);
  }
});

channelRouter.get('/channels/sync-runs', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { limit, offset } = pageParams(req);
  const where = ['sr.property_id = ?'];
  const params: Array<string | number> = [pid];
  if (req.query.listingId) { where.push('sr.channel_listing_id = ?'); params.push(Number(req.query.listingId)); }
  const total = (await db.prepare(`SELECT COUNT(*) AS cnt FROM channel_sync_runs sr WHERE ${where.join(' AND ')}`).get(...params) as { cnt: number }).cnt;
  const runs = await db.prepare(
    `SELECT sr.*, c.name_ar AS channel_name_ar, r.room_number, su.name_ar AS suite_name_ar
     FROM channel_sync_runs sr
     LEFT JOIN channel_listings cl ON cl.id = sr.channel_listing_id
     LEFT JOIN channels c ON c.id = cl.channel_id
     LEFT JOIN rooms r ON r.id = cl.room_id
     LEFT JOIN suites su ON su.id = cl.suite_id
     WHERE ${where.join(' AND ')}
     ORDER BY sr.started_at DESC, sr.id DESC LIMIT ? OFFSET ?`
  ).all(...params, limit, offset);
  res.json({ runs, total, page: Math.floor(offset / limit) + 1, pages: Math.max(1, Math.ceil(total / limit)) });
});

// ─── Settlements & payouts ─────────────────────────────────────────────────

channelRouter.get('/channels/settlements', requireAuth, requirePermission('accounting.view', 'cash.view', 'profit_distribution.view', 'owner_reports.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const where = ['s.property_id = ?'];
  const params: Array<string | number> = [pid];
  if (req.query.channelId) { where.push('s.channel_id = ?'); params.push(Number(req.query.channelId)); }
  if (req.query.periodMonth) { where.push('s.period_month = ?'); params.push(String(req.query.periodMonth)); }
  const settlements = await db.prepare(
    `SELECT s.*, c.code AS channel_code, c.name_ar AS channel_name_ar, c.settlement_mode,
            (SELECT COUNT(*) FROM channel_settlement_lines l WHERE l.settlement_id = s.id) AS lines_count
     FROM channel_settlements s JOIN channels c ON c.id = s.channel_id
     WHERE ${where.join(' AND ')} ORDER BY s.period_month DESC, s.id DESC`
  ).all(...params);
  res.json({ settlements });
});

channelRouter.get('/channels/settlements/:id', requireAuth, requirePermission('accounting.view', 'cash.view', 'profit_distribution.view', 'owner_reports.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const settlement = await db.prepare(
    `SELECT s.*, c.code AS channel_code, c.name_ar AS channel_name_ar, c.settlement_mode
     FROM channel_settlements s JOIN channels c ON c.id = s.channel_id WHERE s.id = ? AND s.property_id = ?`
  ).get(id, pid);
  if (!settlement) { res.status(404).json({ error: 'NOT_FOUND', message: 'Settlement not found' }); return; }
  const lines = await db.prepare(
    `SELECT l.*, s.check_in_date, s.check_out_date, r.room_number, bk.booking_number, bk.currency
     FROM channel_settlement_lines l
     JOIN stays s ON s.id = l.stay_id JOIN rooms r ON r.id = s.room_id JOIN bookings bk ON bk.id = l.booking_id
     WHERE l.settlement_id = ? ORDER BY s.check_out_date ASC, l.id ASC`
  ).all(id);
  const payouts = await db.prepare(
    `SELECT p.*, cc.name_ar AS container_name_ar FROM channel_payouts p
     LEFT JOIN cash_containers cc ON cc.id = p.container_id
     WHERE p.settlement_id = ? ORDER BY p.received_date DESC, p.id DESC`
  ).all(id);
  res.json({ settlement, lines, payouts });
});

channelRouter.post('/channels/settlements/generate', requireAuth, requirePermission('admin.settings'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  try {
    if (b.stayId) {
      const id = await generatePerReservationSettlement(db, pid, Number(b.stayId));
      res.json({ ok: true, settlementId: id });
      return;
    }
    const channelId = Number(b.channelId);
    const periodMonth = String(b.periodMonth || '');
    if (!channelId || !/^\d{4}-\d{2}$/.test(periodMonth)) {
      res.status(400).json({ error: 'INVALID_INPUT', message: 'channelId and periodMonth (YYYY-MM) are required, or stayId for a per-reservation settlement' });
      return;
    }
    const id = await generateMonthlySettlement(db, pid, channelId, periodMonth);
    res.json({ ok: true, settlementId: id });
  } catch (e) {
    handleChannelError(res, e);
  }
});

channelRouter.post('/channels/settlements/:id/payouts', requireAuth, requirePermission('payments.record'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  const settlement = await db.prepare('SELECT channel_id FROM channel_settlements WHERE id = ? AND property_id = ?').get(Number(req.params.id), pid) as { channel_id: number } | undefined;
  if (!settlement) { res.status(404).json({ error: 'NOT_FOUND', message: 'Settlement not found' }); return; }
  try {
    const out = await recordPayout(db, pid, {
      channelId: settlement.channel_id,
      settlementId: Number(req.params.id),
      amount: b.amount,
      currency: String(b.currency || 'EGP'),
      fxRate: b.fxRate ?? null,
      reference: String(b.reference || ''),
      receivedDate: String(b.receivedDate || ''),
      containerId: Number(b.containerId),
      userId: req.user!.id,
      note: String(b.note || '')
    });
    res.status(201).json({ ok: true, ...out });
  } catch (e) {
    handleChannelError(res, e);
  }
});

channelRouter.post('/channels/settlements/:id/write-off', requireAuth, requirePermission('admin.settings'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  try {
    const out = await writeOffVariance(db, pid, {
      settlementId: Number(req.params.id),
      amount: b.amount,
      reason: String(b.reason || ''),
      userId: req.user!.id,
      username: req.user!.username
    });
    res.json({ ok: true, ...out });
  } catch (e) {
    handleChannelError(res, e);
  }
});

// ─── Booking channel money + the hard collect rule ─────────────────────────

channelRouter.get('/channels/bookings/:id/money', requireAuth, requirePermission('reservations.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const bookingId = Number(req.params.id);
  const booking = await db.prepare(
    `SELECT bk.*, c.code AS channel_code, c.name_ar AS channel_name_ar
     FROM bookings bk LEFT JOIN channels c ON c.id = bk.channel_id
     WHERE bk.id = ? AND bk.property_id = ?`
  ).get(bookingId, pid) as Record<string, unknown> | undefined;
  if (!booking) { res.status(404).json({ error: 'NOT_FOUND', message: 'Booking not found' }); return; }
  const stays = await db.prepare(
    `SELECT s.*, r.room_number FROM stays s JOIN rooms r ON r.id = s.room_id WHERE s.booking_id = ? ORDER BY s.id ASC`
  ).all(bookingId);
  const channelStays = stays.filter((s: Record<string, unknown>) => s.collection_mode === 'CHANNEL_COLLECTED' && !s.extension_of_stay_id);
  const extensionStays = stays.filter((s: Record<string, unknown>) => s.extension_of_stay_id);
  const outstanding = await getChannelOutstanding(db, pid, bookingId);
  res.json({
    booking,
    stays,
    channelStays,
    extensionStays,
    channelGross: channelStays.reduce((sum: number, s: Record<string, unknown>) => sum + Number(s.channel_gross || 0), 0),
    channelCommission: channelStays.reduce((sum: number, s: Record<string, unknown>) => sum + Number(s.channel_commission || 0), 0),
    channelNet: channelStays.reduce((sum: number, s: Record<string, unknown>) => sum + Number(s.channel_net_receivable || 0), 0),
    extensionTotal: extensionStays.reduce((sum: number, s: Record<string, unknown>) => sum + Number(s.total_room_amount || 0) + Number(s.half_day_amount || 0), 0),
    outstanding: outstanding.outstanding,
    channelName: outstanding.channelName,
    currency: outstanding.currency
  });
});

// The hard rule (§7.6): a CHANNEL_COLLECTED booking can only be marked
// collected once the payout is actually recorded. Server-side, 409 until then.
channelRouter.post('/channels/bookings/:id/collect', requireAuth, requirePermission('payments.record', 'frontdesk.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  try {
    const out = await assertChannelCollected(db, pid, Number(req.params.id));
    res.json({ ok: true, collected: true, ...out });
  } catch (e) {
    handleChannelError(res, e);
  }
});

channelRouter.get('/channels/summary', requireAuth, requirePermission('accounting.view', 'cash.view', 'owner_reports.view', 'approvals.decide'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const openConflicts = (await db.prepare("SELECT COUNT(*) AS cnt FROM channel_conflicts WHERE property_id = ? AND status = 'OPEN'").get(pid) as { cnt: number }).cnt;
  const failingFeeds = await db.prepare(
    `SELECT cl.id, c.name_ar AS channel_name_ar, r.room_number, cl.last_error
     FROM channel_listings cl JOIN channels c ON c.id = cl.channel_id LEFT JOIN rooms r ON r.id = cl.room_id
     WHERE cl.property_id = ? AND cl.is_active = true AND cl.last_import_status = 'FAILED'`
  ).all(pid);
  const neverSynced = (await db.prepare("SELECT COUNT(*) AS cnt FROM channel_listings WHERE property_id = ? AND is_active = true AND last_import_status = 'NEVER' AND feed_import_url != ''").get(pid) as { cnt: number }).cnt;
  const receivable = await db.prepare(
    `SELECT COALESCE(SUM(s.channel_net_receivable - COALESCE((SELECT SUM(l.received) FROM channel_settlement_lines l WHERE l.stay_id = s.id), 0)), 0) AS total,
            COALESCE(SUM(CASE WHEN c.code = 'BOOKING_COM' THEN s.channel_net_receivable - COALESCE((SELECT SUM(l.received) FROM channel_settlement_lines l WHERE l.stay_id = s.id), 0) ELSE 0 END), 0) AS booking_com,
            COALESCE(SUM(CASE WHEN c.code = 'AIRBNB' THEN s.channel_net_receivable - COALESCE((SELECT SUM(l.received) FROM channel_settlement_lines l WHERE l.stay_id = s.id), 0) ELSE 0 END), 0) AS airbnb
     FROM stays s JOIN bookings b ON b.id = s.booking_id JOIN channels c ON c.id = b.channel_id
     WHERE s.property_id = ? AND s.collection_mode = 'CHANNEL_COLLECTED' AND s.extension_of_stay_id IS NULL
       AND s.status NOT IN ('CANCELLED','NO_SHOW','TENTATIVE') AND s.channel_net_receivable > 0`
  ).get(pid) as { total: number; booking_com: number; airbnb: number };
  const openVariance = (await db.prepare("SELECT COALESCE(SUM(variance),0) AS t FROM channel_settlements WHERE property_id = ? AND variance != 0").get(pid) as { t: number }).t;
  res.json({ openConflicts, failingFeeds, neverSynced, receivable, openVariance });
});
