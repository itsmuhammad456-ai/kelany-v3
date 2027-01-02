import { Router } from 'express';
import { getDb, withTransaction } from '../db/database.ts';
import type { Db } from '../db/database.ts';
import { formatDateISO, addDaysISO, generateToken, hashPassword, roundMoney, verifyPassword } from '../utils/crypto.ts';
import { type AuthedRequest, requireAuth, requirePermission, writeAuditLog } from '../middleware/auth.ts';
import { broadcastEvent } from '../ws.ts';
import { limitOffsetParams, pageParams } from '../utils/pagination.ts';
import { getEffectiveSettings, updateEffectiveSettings } from '../services/settingsService.ts';
import { notificationVisibilityWhere } from '../services/notificationService.ts';
import { runNotificationDigests } from '../services/notificationDigests.ts';
import { nextMonthStart, nowSql } from '../services/hrService.ts';
import { getBaseCurrency } from '../services/fxService.ts';
import { getAvailableRooms, getReceivablesBase } from '../services/reservationService.ts';
import { computeCollections, todayInPropertyTimezone } from '../services/collectionService.ts';
import { computeCashTotals, enrichCashBoxes } from './financeRoutes.ts';
import { maskNationalId } from '../services/guestMergeService.ts';
import { loginRateLimiter } from '../utils/loginRateLimit.ts';
import { escapeLike } from '../../src/lib/guestSearch.ts';

// QA 2026-12-25: unknown/inactive usernames compare against this dummy
// hash so response time does not enumerate which usernames exist.
const DUMMY_PASSWORD_HASH = hashPassword(`dummy-${Math.random()}-${Date.now()}`);

export const authRouter = Router();

// ===== HR TRACK: role/user change log + admin safety guards =====
// Every write to roles / role_permissions / users.role_id /
// users.is_active writes BOTH an audit_logs row (full JSON) and a
// role_change_logs row (readable line), in the same transaction.

type RoleChangeKind =
  | 'ROLE_CREATED' | 'ROLE_UPDATED' | 'ROLE_DEACTIVATED'
  | 'PERMISSION_GRANTED' | 'PERMISSION_REVOKED'
  | 'USER_ROLE_CHANGED' | 'USER_CREATED' | 'USER_DEACTIVATED' | 'USER_REACTIVATED';

async function lastAuditId(db: Db, propertyId: number): Promise<number | null> {
  const row = await db
    .prepare('SELECT id FROM audit_logs WHERE property_id = ? ORDER BY id DESC LIMIT 1')
    .get(propertyId) as { id: number } | undefined;
  return row ? Number(row.id) : null;
}

async function writeRoleChangeLog(
  db: Db,
  params: {
    propertyId: number;
    actorId: number;
    targetType: 'ROLE' | 'USER' | 'PERMISSION';
    targetId: number;
    targetLabel: string;
    changeKind: RoleChangeKind;
    detailAr: string;
  }
): Promise<void> {
  await db.prepare(
    `INSERT INTO role_change_logs (property_id, actor_id, target_type, target_id, target_label, change_kind, detail_ar, audit_log_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    params.propertyId, params.actorId, params.targetType, params.targetId,
    params.targetLabel, params.changeKind, params.detailAr, await lastAuditId(db, params.propertyId)
  );
}

async function roleHasPermission(db: Db, roleId: number, code: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
       WHERE rp.role_id = ? AND p.code = ? LIMIT 1`
    )
    .get(roleId, code) as { ok: number } | undefined;
  return Boolean(row);
}

async function activeUsersWithPermission(
  db: Db,
  propertyId: number,
  code: string,
  excludeUserId?: number
): Promise<Array<{ id: number; username: string; full_name: string }>> {
  return await db
    .prepare(
      `SELECT u.id, u.username, u.full_name FROM users u
       JOIN role_permissions rp ON rp.role_id = u.role_id
       JOIN permissions p ON p.id = rp.permission_id
       WHERE u.property_id = ? AND u.is_active = true AND p.code = ? AND u.id != ?
       GROUP BY u.id ORDER BY u.id ASC`
    )
    .all(propertyId, code, excludeUserId ?? -1) as Array<{ id: number; username: string; full_name: string }>;
}

/** Blockers that refuse a deactivation: open shift / pending approvals the user filed. */
async function deactivationBlockers(db: Db, propertyId: number, targetUserId: number): Promise<string[]> {
  const blockers: string[] = [];
  const openShifts = await db
    .prepare(`SELECT shift_number FROM fd_shifts WHERE property_id = ? AND opened_by = ? AND status = 'OPEN'`)
    .all(propertyId, targetUserId) as Array<{ shift_number: string }>;
  for (const s of openShifts) blockers.push(`وردية مفتوحة (${s.shift_number})`);
  const pending = await db
    .prepare(`SELECT COUNT(*) AS c FROM approval_requests WHERE property_id = ? AND requested_by = ? AND status = 'PENDING_APPROVAL'`)
    .get(propertyId, targetUserId) as { c: number };
  if (Number(pending.c || 0) > 0) blockers.push(`${pending.c} طلب اعتماد معلق بانتظار البت`);
  return blockers;
}

authRouter.post('/auth/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    res.status(400).json({ error: 'MISSING_CREDENTIALS', message: 'اكتب اسم المستخدم وكلمة المرور أولاً.' });
    return;
  }
  // Bounded rate limit (10 failures / 15 min per IP+username -> 60s
  // pause, then reset): slows guessing, never locks the manager out
  // permanently.
  const retryAfter = loginRateLimiter.tryBegin(req.ip || '', String(username));
  if (retryAfter > 0) {
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'LOGIN_RATE_LIMITED', message: `محاولات دخول كتيرة غلط — استنى ${retryAfter} ثانية وحاول تاني.` });
    return;
  }
  const db = getDb();
  const user = await db
    .prepare(
      `SELECT u.*, r.code AS role_code, r.name_ar AS role_name_ar, r.name_en AS role_name_en
       FROM users u JOIN roles r ON r.id = u.role_id
       WHERE u.username = ? AND u.is_active = true`
    )
    .get(String(username).trim()) as
    | {
        id: number;
        property_id: number;
        username: string;
        password_hash: string;
        full_name: string;
        role_id: number;
        role_code: string;
        role_name_ar: string;
        role_name_en: string;
        department: string;
        preferred_lang: string;
      }
    | undefined;

  const passwordOk = verifyPassword(String(password), user ? user.password_hash : DUMMY_PASSWORD_HASH);
  if (!user || !passwordOk) {
    loginRateLimiter.recordFailure(req.ip || '', String(username));
    res.status(401).json({ error: 'INVALID_LOGIN', message: 'اسم المستخدم أو كلمة المرور غير صحيحة — راجعهم وحاول تاني.' });
    return;
  }
  loginRateLimiter.recordSuccess(req.ip || '', String(username));

  const token = generateToken();
  const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 24 * 7).toISOString().replace('T', ' ').slice(0, 19);

  await withTransaction(async () => {
    const db = getDb();
    await db.prepare(
      `INSERT INTO user_sessions (token, user_id, property_id, ip_address, user_agent, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(token, user.id, user.property_id, req.ip || '', req.headers['user-agent'] || '', expiresAt);

    await db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowSql(), user.id);
    await writeAuditLog(db, {
      propertyId: user.property_id,
      userId: user.id,
      username: user.username,
      action: 'LOGIN',
      entityType: 'USER',
      entityId: user.id,
      ipAddress: req.ip || ''
    });
  });

  const perms = await db
    .prepare('SELECT p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ?')
    .all(user.role_id) as { code: string }[];

  const property = await db.prepare('SELECT * FROM properties WHERE id = ?').get(user.property_id);

  res.json({
    token,
    user: {
      id: user.id,
      propertyId: user.property_id,
      username: user.username,
      fullName: user.full_name,
      roleCode: user.role_code,
      roleNameAr: user.role_name_ar,
      roleNameEn: user.role_name_en,
      department: user.department,
      preferredLang: user.preferred_lang,
      permissions: perms.map((p) => p.code)
    },
    property
  });
});

authRouter.post('/auth/logout', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  await db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE token = ?').run(nowSql(), req.sessionToken!);
  res.json({ ok: true });
});

authRouter.get('/auth/me', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const property = await db.prepare('SELECT * FROM properties WHERE id = ?').get(req.user!.propertyId) as Record<string, unknown> | undefined;
  if (property && !req.user!.permissions.includes('admin.settings')) {
    for (const k of ['tax_number', 'taxpayer_activity_code', 'branch_id']) delete property[k];
  }
  res.json({ user: req.user, property });
});

authRouter.get('/dashboard', requireAuth, requirePermission('dashboard.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const today = formatDateISO();
  const monthPrefix = today.slice(0, 7);

  // QA31 (perf): every independent dashboard aggregate in ONE
  // parallel round, with same-table sums merged (arrivals+departures,
  // revenue today/month + expenses month, the three department sales,
  // maintenance + out-of-order rooms). Was ~18 sequential awaits —
  // on Supabase each is a network round trip. Same predicates, same
  // values; only the fetching changed.
  const monthStart = `${monthPrefix}-01`;
  const monthEnd = nextMonthStart(monthPrefix);
  const [
    roomStats, stayCounts, moneySums, pendingPayments, pendingApprovalsCount,
    receivablesRes, deptSales, enrichedBoxes, baseCurrency, inventoryValue,
    lowStockCount, maintenanceSummaryRow, availabilityGroup, recentApprovals, cashBoxes
  ] = await Promise.all([
    db.prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'AVAILABLE' THEN 1 ELSE 0 END) AS available,
         SUM(CASE WHEN status = 'OCCUPIED' THEN 1 ELSE 0 END) AS occupied,
         SUM(CASE WHEN status = 'RESERVED' THEN 1 ELSE 0 END) AS reserved,
         SUM(CASE WHEN status = 'DIRTY' THEN 1 ELSE 0 END) AS dirty,
         SUM(CASE WHEN status = 'CLEANING' THEN 1 ELSE 0 END) AS cleaning,
         SUM(CASE WHEN status IN ('MAINTENANCE','OUT_OF_SERVICE') THEN 1 ELSE 0 END) AS maintenance
       FROM rooms WHERE property_id = ? AND is_active = true`
    ).get(pid) as Promise<Record<string, number>>,
    db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN check_in_date = ? AND status = 'CONFIRMED' THEN 1 ELSE 0 END), 0) AS arrivals,
         COALESCE(SUM(CASE WHEN check_out_date = ? AND status = 'CHECKED_IN' THEN 1 ELSE 0 END), 0) AS departures
       FROM stays WHERE property_id = ?
         AND ((check_in_date = ? AND status = 'CONFIRMED') OR (check_out_date = ? AND status = 'CHECKED_IN'))`
    ).get(today, today, pid, today, today) as Promise<{ arrivals: number; departures: number }>,
    db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN coa.account_type = 'REVENUE' AND je.entry_date = ? THEN jl.credit - jl.debit ELSE 0 END), 0) AS rev_today,
         COALESCE(SUM(CASE WHEN coa.account_type = 'REVENUE' THEN jl.credit - jl.debit ELSE 0 END), 0) AS rev_month,
         COALESCE(SUM(CASE WHEN coa.account_type = 'EXPENSE' THEN jl.debit - jl.credit ELSE 0 END), 0) AS exp_month
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.status = 'POSTED' AND je.entry_date >= ? AND je.entry_date < ?
         AND coa.account_type IN ('REVENUE', 'EXPENSE')`
    ).get(today, pid, monthStart, monthEnd) as Promise<{ rev_today: number; rev_month: number; exp_month: number }>,
    db.prepare("SELECT COALESCE(SUM(amount), 0) AS amt, COUNT(*) AS cnt FROM payments WHERE property_id = ? AND status = 'PENDING_APPROVAL'")
      .get(pid) as Promise<{ amt: number; cnt: number }>,
    db.prepare("SELECT COUNT(*) AS cnt FROM approval_requests WHERE property_id = ? AND status = 'PENDING_APPROVAL'")
      .get(pid).then((r: { cnt: number }) => r.cnt) as Promise<number>,
    // Receivables = what guests still owe, in the BASE currency, as ONE
    // SQL aggregate over bookings that still owe (speed batch B — was a
    // sequential getBookingFinancialSummary loop over ALL bookings,
    // 2.85s at 3,003). Same money rules: tentative excluded, pending
    // never collected, a currency with NO stored rate is EXCLUDED and
    // reported in receivablesFxUnconvertedCurrencies (never 1:1).
    getReceivablesBase(db, pid),
    db.prepare(
      `SELECT 'fb' AS k, COALESCE(SUM(total_amount), 0) AS amt FROM pos_orders
         WHERE property_id = ? AND payment_status != 'VOIDED' AND created_at >= ? AND created_at < ?
       UNION ALL
       SELECT 'laundry', COALESCE(SUM(total_amount), 0) FROM laundry_orders
         WHERE property_id = ? AND status != 'CANCELLED' AND received_date >= ? AND received_date < ?
       UNION ALL
       SELECT 'tours', COALESCE(SUM(total_amount), 0) FROM tour_bookings
         WHERE property_id = ? AND status != 'CANCELLED' AND tour_date >= ? AND tour_date < ?`
    ).all(pid, monthStart, monthEnd, pid, monthStart, monthEnd, pid, monthStart, monthEnd) as Promise<Array<{ k: string; amt: number }>>,
    enrichCashBoxes(db, pid),
    getBaseCurrency(db, pid),
    db.prepare('SELECT COALESCE(SUM(quantity * avg_cost), 0) AS amt FROM stock_balances WHERE property_id = ?')
      .get(pid).then((r: { amt: number }) => r.amt) as Promise<number>,
    db.prepare(
      `SELECT COUNT(*) AS cnt FROM inventory_items ii
       LEFT JOIN (SELECT item_id, SUM(quantity) AS qty FROM stock_balances WHERE property_id = ? GROUP BY item_id) sb ON sb.item_id = ii.id
       WHERE ii.property_id = ? AND ii.is_active = true AND ii.reorder_level > 0 AND COALESCE(sb.qty, 0) <= ii.reorder_level`
    ).get(pid, pid).then((r: { cnt: number }) => r.cnt) as Promise<number>,
    db.prepare(
      `SELECT
         SUM(CASE WHEN status IN ('OPEN','IN_PROGRESS') THEN 1 ELSE 0 END) AS open_count,
         SUM(CASE WHEN status IN ('OPEN','IN_PROGRESS') AND priority = 'URGENT' THEN 1 ELSE 0 END) AS urgent,
         SUM(CASE WHEN status IN ('OPEN','IN_PROGRESS')
                   AND assigned_employee_id IS NULL AND assigned_to IS NULL THEN 1 ELSE 0 END) AS unassigned,
         (SELECT COUNT(DISTINCT room_id) FROM maintenance_requests
           WHERE property_id = ? AND stop_sale_room = true
             AND status IN ('OPEN','IN_PROGRESS') AND room_id IS NOT NULL) AS out_of_order
       FROM maintenance_requests WHERE property_id = ?`
    ).get(pid, pid) as Promise<{ open_count: number; urgent: number; unassigned: number; out_of_order: number }>,
    // Availability by room type for TONIGHT (today → tomorrow), from the
    // single availability source in v3 — the bookings, via
    // getAvailableRooms: a room is free when no overlapping stay /
    // channel block covers the night and it is not in MAINTENANCE /
    // OUT_OF_SERVICE. The rooms.status counts above are deliberately NOT
    // reused here: a status can lag the bookings (e.g. a room still
    // marked AVAILABLE after a stay was created), and two sources would
    // let the dashboard contradict the booking flow (the V1/V2 defect).
    // Speed batch B: ONE getAvailableRooms call for all types (was one
    // per type + a count query per type), grouped in JS.
    Promise.all([
      db.prepare('SELECT id, name_ar, name_en FROM room_types WHERE property_id = ? ORDER BY id')
        .all(pid) as Promise<Array<{ id: number; name_ar: string; name_en: string }>>,
      getAvailableRooms(db, pid, today, addDaysISO(today, 1)),
      db.prepare('SELECT room_type_id, COUNT(*) AS cnt FROM rooms WHERE property_id = ? AND is_active = true GROUP BY room_type_id')
        .all(pid) as Promise<Array<{ room_type_id: number; cnt: number }>>
    ]),
    db.prepare(
      `SELECT ar.*, u.full_name AS requester_name
       FROM approval_requests ar JOIN users u ON u.id = ar.requested_by
       WHERE ar.property_id = ? AND ar.status = 'PENDING_APPROVAL'
       ORDER BY ar.requested_at DESC LIMIT 8`
    ).all(pid),
    db.prepare('SELECT id, code, name_ar, name_en, box_type, current_balance, currency FROM cash_boxes WHERE property_id = ? AND is_active = true')
      .all(pid)
  ]);
  const arrivalsToday = stayCounts.arrivals;
  const departuresToday = stayCounts.departures;
  const revToday = moneySums.rev_today;
  const revMonth = moneySums.rev_month;
  const expMonth = moneySums.exp_month;
  const { total: receivables, unconvertedCurrencies: receivablesFxUnconvertedCurrencies } = receivablesRes;
  const deptSale = (k: string) => Number(deptSales.find((r) => r.k === k)?.amt || 0);
  const fbSalesMonth = deptSale('fb');
  const laundrySalesMonth = deptSale('laundry');
  const toursSalesMonth = deptSale('tours');
  // Cash on hand, in the base currency: shared wallets counted once,
  // foreign boxes converted at the latest stored rate (the old plain
  // SUM added a USD box's dollars 1:1 to EGP boxes).
  const cashTotal = computeCashTotals(enrichedBoxes, baseCurrency).grand_total;
  const openMaintenance = Number(maintenanceSummaryRow?.open_count || 0);
  const maintenanceSummary = {
    open: openMaintenance,
    urgent: Number(maintenanceSummaryRow?.urgent || 0),
    unassigned: Number(maintenanceSummaryRow?.unassigned || 0),
    outOfOrderRooms: Number(maintenanceSummaryRow?.out_of_order || 0)
  };
  const totalRooms = roomStats.total || 1;
  const occupancyRate = roundMoney(((roomStats.occupied || 0) / totalRooms) * 100);
  const [roomTypesForAvailability, availableRoomsTonight, roomTotalsByType] = availabilityGroup;
  const availableCountByType = new Map<number, number>();
  for (const room of availableRoomsTonight) {
    const typeId = Number((room as Record<string, unknown>).room_type_id);
    availableCountByType.set(typeId, (availableCountByType.get(typeId) || 0) + 1);
  }
  const totalByType = new Map(roomTotalsByType.map((r) => [Number(r.room_type_id), Number(r.cnt)]));
  const availableByType = roomTypesForAvailability.map((rt) => ({
    id: rt.id,
    nameAr: rt.name_ar,
    nameEn: rt.name_en,
    total: totalByType.get(rt.id) || 0,
    available: availableCountByType.get(rt.id) || 0
  }));

  // Speed batch B: home-screen badge counters merged into the
  // dashboard response (the home page fired ~11 requests: hr/overview
  // for a count, admin/users, admin/roles, guests, cash/containers,
  // profit overview, channels/summary, fb shift, fd shift + envelope,
  // collections). Each counter is permission-gated exactly like its
  // own endpoint; null = no permission / not applicable. The old
  // endpoints stay untouched (compat).
  const perms = new Set(req.user!.permissions);
  const hasPerm = (...codes: string[]) => codes.some((c) => perms.has(c));
  const countOf = async (sql: string, ...args: Array<string | number>) =>
    Number(((await db.prepare(sql).get(...args)) as { c: number }).c || 0);
  const [
    employeesCount, usersCount, rolesCount, guestsCount, containersRow,
    partnerPayable, channelSummary, fbShift, fdShiftRow, collectionsCounts
  ] = await Promise.all([
    hasPerm('hr.view') ? countOf('SELECT COUNT(*) AS c FROM employees WHERE property_id = ?', pid) : null,
    hasPerm('admin.users', 'users.view', 'users.manage') ? countOf('SELECT COUNT(*) AS c FROM users WHERE property_id = ?', pid) : null,
    hasPerm('roles.view', 'roles.manage', 'admin.users') ? countOf('SELECT COUNT(*) AS c FROM roles') : null,
    hasPerm('guests.view') ? countOf('SELECT COUNT(*) AS c FROM guests WHERE property_id = ? AND merged_into_guest_id IS NULL', pid) : null,
    hasPerm('cash.view', 'payments.record')
      ? db.prepare(
          `SELECT COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN is_shared = true THEN 1 ELSE 0 END), 0) AS shared
           FROM cash_containers WHERE property_id = ?`
        ).get(pid) as Promise<{ total: number; shared: number }>
      : null,
    hasPerm('profit_distribution.manage')
      ? db.prepare(
          `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS amt
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.journal_entry_id
           JOIN chart_of_accounts coa ON coa.id = jl.account_id
           WHERE coa.property_id = ? AND coa.code = '2305' AND je.status IN ('POSTED','REVERSED')`
        ).get(pid).then((r: { amt: number }) => roundMoney(Math.abs(Number(r.amt || 0))))
      : null,
    hasPerm('reservations.view')
      ? Promise.all([
          countOf("SELECT COUNT(*) AS c FROM channel_conflicts WHERE property_id = ? AND status = 'OPEN'", pid),
          db.prepare(
            `SELECT COALESCE(SUM(s.channel_net_receivable - COALESCE((SELECT SUM(l.received) FROM channel_settlement_lines l WHERE l.stay_id = s.id), 0)), 0) AS total
             FROM stays s JOIN bookings b ON b.id = s.booking_id JOIN channels c ON c.id = b.channel_id
             WHERE s.property_id = ? AND s.collection_mode = 'CHANNEL_COLLECTED' AND s.extension_of_stay_id IS NULL
               AND s.status NOT IN ('CANCELLED','NO_SHOW','TENTATIVE') AND s.channel_net_receivable > 0`
          ).get(pid) as Promise<{ total: number }>
        ]).then(([openConflicts, receivable]) => ({
          openConflicts,
          // QA29 roles: channel money owed is accounting data (same
          // gate as GET /channels/summary) — reception keeps the
          // conflicts count for operations, never the receivable total.
          receivable: { total: hasPerm('accounting.view', 'cash.view', 'owner_reports.view', 'approvals.decide') ? roundMoney(Number(receivable.total || 0)) : null }
        }))
      : null,
    hasPerm('fb.view')
      ? db.prepare(
          `SELECT s.id, s.status, s.opened_at, s.opening_cash, u.full_name AS opened_by_name
           FROM fb_shifts s LEFT JOIN users u ON u.id = s.opened_by
           WHERE s.property_id = ? ORDER BY s.id DESC LIMIT 1`
        ).get(pid).then((r: unknown) => (r as Record<string, unknown> | undefined) || null)
      : null,
    hasPerm('shifts.view')
      ? db.prepare(
          `SELECT id, shift_number, shift_name, status FROM fd_shifts
           WHERE property_id = ?
           ORDER BY (CASE WHEN status = 'OPEN' THEN 0 WHEN status = 'CLOSED' THEN 1 ELSE 2 END), opened_at DESC, id DESC
           LIMIT 1`
        ).get(pid) as Promise<{ id: number; shift_number: string; shift_name: string; status: string } | undefined>
      : null,
    hasPerm('frontdesk.operate', 'reservations.view')
      ? computeCollections(db, pid, await todayInPropertyTimezone(db, pid))
          .then((r) => ({ rows: r.rows.length, overdueRows: r.overdueRows.length }))
          .catch(() => null)
      : null
  ]);
  let fdShift: { number: string; name: string; status: string; pendingCount: number; pendingTotal: number } | null = null;
  if (fdShiftRow) {
    // Pending envelope ops (live status, same rule as buildEnvelope):
    // frozen SKIPPED/FAILED never pending; else the payment/expense
    // live status wins; else the frozen status.
    const pendingRow = await db
      .prepare(
        `SELECT COUNT(*) AS c,
                COALESCE(SUM(CASE WHEN so.direction = 'OUTBOUND' THEN -so.amount ELSE so.amount END), 0) AS total
         FROM fd_shift_operations so
         LEFT JOIN payments p ON so.operation_type = 'PAYMENT' AND p.id = so.entity_id
         LEFT JOIN expenses e ON so.operation_type = 'EXPENSE' AND e.id = so.entity_id
         WHERE so.property_id = ? AND so.shift_id = ?
           AND so.status NOT IN ('SKIPPED','FAILED')
           AND (CASE WHEN COALESCE(p.status, e.status) IS NOT NULL
                     THEN CASE WHEN COALESCE(p.status, e.status) = 'PENDING_APPROVAL' THEN 1 ELSE 0 END
                     ELSE CASE WHEN so.status = 'PENDING' THEN 1 ELSE 0 END END) = 1`
      )
      .get(pid, fdShiftRow.id) as { c: number; total: number };
    fdShift = {
      number: fdShiftRow.shift_number,
      name: fdShiftRow.shift_name,
      status: fdShiftRow.status,
      pendingCount: Number(pendingRow.c || 0),
      pendingTotal: roundMoney(Number(pendingRow.total || 0))
    };
  }
  const homeBadges = {
    employeesCount,
    usersCount,
    rolesCount,
    guestsCount,
    containersCount: containersRow ? { total: Number(containersRow.total || 0), shared: Number(containersRow.shared || 0) } : null,
    partnerPayable,
    channelSummary,
    fbShift,
    fdShift,
    collections: collectionsCounts
  };

  // Role scoping (069): dashboard.view alone never leaks money.
  // Revenue/expenses/cash/inventory value need a money permission;
  // department sales need that department (or money); receivables
  // need reservations; approvals need approvals.view. Non-manager
  // roles (HK/maintenance/tours/buffet/laundry/reception) get nulls.
  const canMoney = hasPerm('accounting.view', 'cash.view', 'reports.view');
  res.json({
    rooms: roomStats,
    availableByType: hasPerm('rooms.view') ? availableByType : [],
    occupancyRate,
    arrivalsToday,
    departuresToday,
    revenueToday: canMoney ? roundMoney(revToday) : null,
    revenueMonth: canMoney ? roundMoney(revMonth) : null,
    expensesMonth: canMoney ? roundMoney(expMonth) : null,
    netOperatingMonth: canMoney ? roundMoney(revMonth - expMonth) : null,
    receivables: hasPerm('reservations.view') ? roundMoney(Math.max(0, receivables)) : null,
    receivablesFxUnconvertedCurrencies: hasPerm('reservations.view') ? receivablesFxUnconvertedCurrencies : [],
    pendingPaymentsAmount: hasPerm('payments.view') ? roundMoney(pendingPayments.amt) : null,
    pendingPaymentsCount: hasPerm('payments.view') ? pendingPayments.cnt : null,
    pendingApprovalsCount: hasPerm('approvals.view') ? pendingApprovalsCount : null,
    fbSalesMonth: canMoney || hasPerm('fb.view') ? roundMoney(fbSalesMonth) : null,
    laundrySalesMonth: canMoney || hasPerm('laundry.view') ? roundMoney(laundrySalesMonth) : null,
    toursSalesMonth: canMoney || hasPerm('tours.view') ? roundMoney(toursSalesMonth) : null,
    cashTotal: hasPerm('cash.view') ? roundMoney(cashTotal) : null,
    inventoryValue: canMoney || hasPerm('inventory.view') ? roundMoney(inventoryValue) : null,
    lowStockCount: hasPerm('inventory.view') ? lowStockCount : null,
    openMaintenance: hasPerm('maintenance.view') ? openMaintenance : null,
    maintenanceSummary: hasPerm('maintenance.view') ? maintenanceSummary : null,
    recentApprovals: hasPerm('approvals.view') ? recentApprovals : [],
    cashBoxes: hasPerm('cash.view') ? cashBoxes : [],
    homeBadges
  });
});

authRouter.get('/search', requireAuth, async (req: AuthedRequest, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) {
    res.json({ results: [] });
    return;
  }
  const db = getDb();
  const pid = req.user!.propertyId;
  const perms = new Set(req.user!.permissions);
  // QA 2026-12-25: escape LIKE wildcards — q='%%' enumerated guests.
  const like = `%${escapeLike(q)}%`;
  const results: Array<{ type: string; id: number; title: string; subtitle: string; route: string }> = [];

  if (perms.has('guests.view')) {
    const guests = await db
      .prepare('SELECT id, full_name, full_name_ar, phone, id_number FROM guests WHERE property_id = ? AND merged_into_guest_id IS NULL AND (lower(full_name) LIKE lower(?) ESCAPE \'\\\' OR lower(full_name_ar) LIKE lower(?) ESCAPE \'\\\' OR lower(phone) LIKE lower(?) ESCAPE \'\\\' OR lower(id_number) LIKE lower(?) ESCAPE \'\\\') LIMIT 5')
      .all(pid, like, like, like, like) as Array<{ id: number; full_name: string; full_name_ar: string; phone: string; id_number: string }>;
    for (const g of guests) {
      // Batch A: global search subtitle masks the national ID unless
      // guests.manage (manager/reception) — buffet/laundry/tours see
      // only the last 4 digits, same rule as the guest file itself.
      const shownId = maskNationalId(g.id_number); // QA28: masked by default; reveal endpoint only
      results.push({ type: 'GUEST', id: g.id, title: g.full_name_ar || g.full_name, subtitle: `${g.phone} ${shownId}`, route: '/guests' });
    }
  }

  if (perms.has('reservations.view')) {
    // Same match as the bookings list (number / guest name / phone /
    // room number) so a phone or room number finds the booking too —
    // the home search (program item 13, GAP §13) searches all five keys.
    const bks = await db
      .prepare('SELECT b.id, b.booking_number, b.status, g.full_name_ar, g.full_name FROM bookings b JOIN guests g ON g.id = b.primary_guest_id WHERE b.property_id = ? AND (lower(b.booking_number) LIKE lower(?) ESCAPE \'\\\' OR lower(g.full_name) LIKE lower(?) ESCAPE \'\\\' OR lower(g.full_name_ar) LIKE lower(?) ESCAPE \'\\\' OR lower(g.phone) LIKE lower(?) ESCAPE \'\\\' OR EXISTS (SELECT 1 FROM stays sq JOIN rooms rq ON rq.id = sq.room_id WHERE sq.booking_id = b.id AND lower(rq.room_number) LIKE lower(?) ESCAPE \'\\\')) LIMIT 5')
      .all(pid, like, like, like, like, like) as Array<{ id: number; booking_number: string; status: string; full_name_ar: string; full_name: string }>;
    for (const b of bks) {
      results.push({ type: 'BOOKING', id: b.id, title: b.booking_number, subtitle: `${b.full_name_ar || b.full_name} (${b.status})`, route: '/reservations' });
    }
  }

  if (perms.has('rooms.view')) {
    const rms = await db
      .prepare('SELECT id, room_number, status FROM rooms WHERE property_id = ? AND lower(room_number) LIKE lower(?) ESCAPE \'\\\' LIMIT 5')
      .all(pid, like) as Array<{ id: number; room_number: string; status: string }>;
    for (const r of rms) {
      results.push({ type: 'ROOM', id: r.id, title: `غرفة ${r.room_number}`, subtitle: r.status, route: '/rooms' });
    }
  }

  if (perms.has('invoices.view')) {
    const invs = await db
      .prepare('SELECT id, invoice_number, total_amount, status FROM invoices WHERE property_id = ? AND lower(invoice_number) LIKE lower(?) ESCAPE \'\\\' LIMIT 5')
      .all(pid, like) as Array<{ id: number; invoice_number: string; total_amount: number; status: string }>;
    for (const i of invs) {
      results.push({ type: 'INVOICE', id: i.id, title: i.invoice_number, subtitle: `${i.total_amount} (${i.status})`, route: '/accounting' });
    }
  }

  if (perms.has('inventory.view')) {
    const items = await db
      .prepare('SELECT id, sku, name_ar, name_en FROM inventory_items WHERE property_id = ? AND (lower(sku) LIKE lower(?) ESCAPE \'\\\' OR lower(name_ar) LIKE lower(?) ESCAPE \'\\\' OR lower(name_en) LIKE lower(?) ESCAPE \'\\\' OR lower(barcode) LIKE lower(?) ESCAPE \'\\\') LIMIT 5')
      .all(pid, like, like, like, like) as Array<{ id: number; sku: string; name_ar: string; name_en: string }>;
    for (const it of items) {
      results.push({ type: 'ITEM', id: it.id, title: it.name_ar, subtitle: it.sku, route: '/inventory' });
    }
  }

  res.json({ results });
});

authRouter.get('/notifications', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const user = req.user!;
  // ?unreadOnly=1&category=A,B&before=<id>&offset=N&limit=20 — cursor
  // pagination by id DESC (ids are monotonic with creation order) or
  // offset pagination for the center page's numbered pages. Response
  // adds unreadCount (visible unread rows), total and hasMore.
  const { limit, offset } = limitOffsetParams(req.query as Record<string, unknown>, { defaultLimit: 20, maxLimit: 50 });
  const unreadOnly = req.query.unreadOnly === '1' || req.query.unreadOnly === 'true';
  const before = Number(req.query.before || 0) || 0;
  const categories = String(req.query.category || '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  const severities = String(req.query.severity || '')
    .split(',')
    .map((c) => c.trim())
    .filter((c) => ['info', 'warning', 'error', 'success'].includes(c));
  const { where, params } = notificationVisibilityWhere(user);
  const filters: string[] = [];
  const filterParams: (string | number)[] = [];
  if (unreadOnly) filters.push('read_at IS NULL');
  if (before > 0) {
    filters.push('id < ?');
    filterParams.push(before);
  }
  if (categories.length > 0) {
    filters.push(`category IN (${categories.map(() => '?').join(', ')})`);
    filterParams.push(...categories);
  }
  if (severities.length > 0) {
    filters.push(`severity IN (${severities.map(() => '?').join(', ')})`);
    filterParams.push(...severities);
  }
  const extra = filters.length > 0 ? ` AND ${filters.join(' AND ')}` : '';
  const rows = await db
    .prepare(
      `SELECT * FROM notifications WHERE ${where}${extra}
       ORDER BY id DESC LIMIT ? OFFSET ?`
    )
    .all(...params, ...filterParams, limit, offset);
  const total = (
    await db.prepare(`SELECT COUNT(*) AS cnt FROM notifications WHERE ${where}${extra}`).get(...params, ...filterParams) as {
      cnt: number;
    }
  ).cnt;
  const hasMore = offset + rows.length < total;
  const unreadCount = (
    await db.prepare(`SELECT COUNT(*) AS cnt FROM notifications WHERE ${where} AND read_at IS NULL`).get(...params) as {
      cnt: number;
    }
  ).cnt;
  res.json({ notifications: rows, unreadCount, total, hasMore });
});

authRouter.post('/notifications/read', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const user = req.user!;
  const { id } = req.body || {};
  const { where, params } = notificationVisibilityWhere(user);
  if (id) {
    const upd = await db
      .prepare(`UPDATE notifications SET is_read = true, read_at = ? WHERE id = ? AND ${where}`)
      .run(nowSql(), Number(id), ...params);
    if (upd.changes === 0) {
      res.status(404).json({ error: 'NOT_FOUND', message: 'Notification not found or not visible to you' });
      return;
    }
    const row = await db.prepare('SELECT read_at FROM notifications WHERE id = ?').get(Number(id)) as { read_at: string };
    res.json({ ok: true, readAt: row.read_at });
  } else {
    await db.prepare(`UPDATE notifications SET is_read = true, read_at = ? WHERE ${where} AND read_at IS NULL`).run(
      nowSql(), ...params
    );
    res.json({ ok: true });
  }
});

// Re-open a row (a manager re-flags something that needs attention).
authRouter.post('/notifications/:id/unread', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const user = req.user!;
  const { where, params } = notificationVisibilityWhere(user);
  const upd = await db
    .prepare(`UPDATE notifications SET is_read = false, read_at = NULL WHERE id = ? AND ${where}`)
    .run(Number(req.params.id), ...params);
  if (upd.changes === 0) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Notification not found or not visible to you' });
    return;
  }
  res.json({ ok: true });
});

// Idempotent on-open / login-time digest checks (no scheduler in the
// server): arrivals/departures today, overdue checkout, deposit
// unpaid, no-show, FX stale. Date-scoped dedup keys make repeat calls
// no-ops — one row per day per type, refreshed while unread.
authRouter.post('/notifications/digests', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const result = await runNotificationDigests(db, req.user!.propertyId);
  res.json({ ok: true, ...result });
});

authRouter.get('/settings', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const full = await getEffectiveSettings(db, req.user!.propertyId);
  const perms = new Set(req.user!.permissions);
  if (perms.has('admin.settings')) { res.json(full); return; }
  // Scoped settings (069): operational knobs only. No approval rules,
  // no cash-box balances, no tax identity, no HR/HK policy unless the
  // role works that area.
  const prop = { ...(full.property as Record<string, unknown>) };
  for (const k of ['tax_number', 'taxpayer_activity_code', 'branch_id', 'address', 'phone', 'email', 'street', 'building_number', 'postal_code']) delete prop[k];
  const allow = new Set([
    'half_day_percent', 'extra_bed_price', 'tentative_hold_hours', 'tentative_warning_hours_before',
    'fx_stale_hours', 'active_currencies', 'payment_methods_enabled', 'fx_auto_refresh_hours',
    'tax_default_on', 'collection_reminder_frequency', 'onboarding_completed',
    'show_void_button', 'show_hard_delete_button', 'show_correct_payment_method_button', 'show_laundry_delete_button'
  ]);
  if (perms.has('expenses.record') || perms.has('expenses.view')) { allow.add('expense_receipt_threshold'); allow.add('expense_receptionist_cap'); }
  const settings: Record<string, string> = {};
  for (const [k, v] of Object.entries(full.settings as Record<string, string>)) {
    if (allow.has(k)) settings[k] = v;
    else if (k.startsWith('hk_') && perms.has('housekeeping.view')) settings[k] = v;
    else if (k.startsWith('hr_') && (perms.has('hr.settings.manage') || perms.has('hr.view') || perms.has('hr.attendance.view'))) settings[k] = v;
  }
  res.json({
    property: prop,
    settings,
    taxPolicy: full.taxPolicy,
    bookingPolicy: full.bookingPolicy,
    fxPolicy: full.fxPolicy,
    paymentMethods: full.paymentMethods,
    approvalRules: [],
    cashBoxes: perms.has('cash.view')
      ? (full.cashBoxes as Array<Record<string, unknown>>).map((b) => ({ id: b.id, code: b.code, name_ar: b.name_ar, name_en: b.name_en, box_type: b.box_type, currency: b.currency, is_active: b.is_active }))
      : []
  });
});

authRouter.put('/settings', requireAuth, requirePermission('admin.settings', 'hr.settings.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  // Policies control (سياسات الحضور والمرتبات) is manager-or-granted:
  // hr.settings.manage alone may save ONLY hr_* policy keys — every
  // other hotel setting still needs admin.settings.
  let body = req.body || {};
  if (!req.user!.permissions.includes('admin.settings')) {
    const hrOnly: Record<string, unknown> = {};
    const src = (body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings) ? body.settings : {}) as Record<string, unknown>;
    // QA27: a mixed save used to silently DROP the non-hr keys and
    // answer 200 — the sender believed tax changed when it did not.
    // Refuse the whole save in Arabic instead of partial silence.
    const foreign = [...Object.keys(body), ...Object.keys(src)]
      .filter((k) => k !== 'settings' && !k.startsWith('hr_'));
    if (foreign.length > 0) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'ليس لديك صلاحية لتعديل إعدادات الفندق — صلاحيتك لسياسات الحضور والمرتبات فقط، ولم يُحفظ أي شيء' });
      return;
    }
    for (const [k, v] of Object.entries({ ...body, ...src })) {
      if (k.startsWith('hr_')) hrOnly[k] = v;
    }
    if (!Object.keys(hrOnly).length) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'ليس لديك صلاحية لتعديل إعدادات الفندق — صلاحيتك لسياسات الحضور والمرتبات فقط' });
      return;
    }
    body = hrOnly;
  }
  try {
    const result = await withTransaction(async () => {
      const db = getDb();
      return await updateEffectiveSettings(db, pid, body, { id: req.user!.id, username: req.user!.username });
    });
    broadcastEvent(pid, 'SETTINGS_CHANGED', {});
    res.json(result);
  } catch (err) {
    const code = (err as Error).message || 'SETTINGS_ERROR';
    res.status(code === 'SETTINGS_CURRENCY_LOCKED' ? 409 : 400).json({
      error: code.startsWith('INVALID_SETTING') || code === 'SETTINGS_CURRENCY_LOCKED' ? code : 'SETTINGS_ERROR',
      message: code === 'SETTINGS_CURRENCY_LOCKED'
        ? 'لا يمكن تغيير العملة الأساسية بعد وجود حجوزات أو مدفوعات أو قيود — كل المبالغ المحفوظة مقوّمة بها، وتغييرها يعيد تسمية الماضي. العملة تُختار عند إنشاء الفندق قبل أي تشغيل'
        : code.startsWith('INVALID_SETTING')
          ? `قيمة الإعداد غير صحيحة (${code.replace('INVALID_SETTING_', '')}) — راجع القيمة وحاول تاني، ولم يُحفظ أي شيء`
          : 'تعذّر حفظ الإعدادات — راجع القيم وحاول تاني'
    });
  }
});

authRouter.get('/admin/users', requireAuth, requirePermission('admin.users', 'users.view', 'users.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const users = await db
    .prepare(
      `SELECT u.id, u.username, u.full_name, u.email, u.phone, u.role_id, u.department, u.is_active, u.last_login_at,
              r.code AS role_code, r.name_ar AS role_name_ar, r.name_en AS role_name_en
       FROM users u JOIN roles r ON r.id = u.role_id WHERE u.property_id = ? ORDER BY u.id ASC`
    )
    .all(req.user!.propertyId);
  const roles = await db.prepare('SELECT * FROM roles ORDER BY id ASC').all();
  res.json({ users, roles });
});

authRouter.post('/admin/users', requireAuth, requirePermission('users.manage', 'admin.users'), async (req: AuthedRequest, res) => {
  const { username, password, fullName, roleId, department, email, phone } = req.body || {};
  if (!username || !password || !fullName || !roleId) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'اسم المستخدم وكلمة السر والاسم الكامل والدور مطلوبون' });
    return;
  }
  const db = getDb();
  const pid = req.user!.propertyId;
  const role = await db.prepare('SELECT id, code, name_ar FROM roles WHERE id = ?').get(Number(roleId)) as
    | { id: number; code: string; name_ar: string }
    | undefined;
  if (!role) {
    res.status(404).json({ error: 'ROLE_NOT_FOUND', message: 'الدور غير موجود' });
    return;
  }
  const existing = await db.prepare('SELECT id FROM users WHERE username = ?').get(String(username).trim()) as { id: number } | undefined;
  if (existing) {
    res.status(409).json({ error: 'USERNAME_DUPLICATE', message: `اسم المستخدم ${String(username).trim()} مستخدم بالفعل` });
    return;
  }
  const pwdHash = hashPassword(String(password));
  const result = await withTransaction(async () => {
    const db = getDb();
    const r = await db
      .prepare(
        `INSERT INTO users (property_id, username, password_hash, full_name, role_id, department, email, phone)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(pid, String(username).trim(), pwdHash, String(fullName), Number(roleId), department || 'general', email || '', phone || '');
    const id = Number(r.lastInsertRowid);
    await writeAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'USER_CREATED',
      entityType: 'USER',
      entityId: id,
      after: { username, fullName, roleId }
    });
    await writeRoleChangeLog(db, {
      propertyId: pid, actorId: req.user!.id, targetType: 'USER', targetId: id,
      targetLabel: String(username).trim(), changeKind: 'USER_CREATED',
      detailAr: `أنشأ المستخدم ${String(username).trim()} (${String(fullName)}) بدور ${role.name_ar}`
    });
    return id;
  });
  res.status(201).json({ id: result });
});

authRouter.patch('/admin/users/:id', requireAuth, requirePermission('users.manage', 'admin.users'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const targetId = Number(req.params.id);
  const { isActive, roleId, password, fullName } = req.body || {};
  const target = await db.prepare('SELECT * FROM users WHERE id = ? AND property_id = ?').get(targetId, pid) as
    | { id: number; username: string; full_name: string; role_id: number; is_active: number }
    | undefined;
  if (!target) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'المستخدم غير موجود' });
    return;
  }
  // Guards (audit §1.2.4): validate the role, refuse self-demotion,
  // self-deactivation, deactivating the last admin, and deactivating
  // a user with open shifts / pending approvals.
  let newRole: { id: number; code: string; name_ar: string } | undefined;
  if (roleId !== undefined) {
    newRole = await db.prepare('SELECT id, code, name_ar FROM roles WHERE id = ?').get(Number(roleId)) as
      | { id: number; code: string; name_ar: string }
      | undefined;
    if (!newRole) {
      res.status(404).json({ error: 'ROLE_NOT_FOUND', message: 'الدور غير موجود' });
      return;
    }
    if (targetId === req.user!.id && !await roleHasPermission(db, newRole.id, 'admin.users')) {
      res.status(403).json({ error: 'SELF_LOCKOUT', message: 'لا يمكنك تغيير دورك أنت إلى دور بلا صلاحية إدارة المستخدمين — ستحرم نفسك من الإدارة' });
      return;
    }
    if (Number(roleId) !== target.role_id && await roleHasPermission(db, target.role_id, 'roles.manage') && !await roleHasPermission(db, newRole.id, 'roles.manage')) {
      const others = await activeUsersWithPermission(db, pid, 'roles.manage', targetId);
      if (others.length === 0) {
        res.status(403).json({ error: 'LAST_ROLES_MANAGER', message: 'لا يمكن نقل هذا المستخدم من دوره — لا يوجد مستخدم نشط آخر يملك إدارة الأدوار' });
        return;
      }
    }
  }
  if (isActive === false && target.is_active) {
    if (targetId === req.user!.id) {
      res.status(403).json({ error: 'SELF_DEACTIVATE', message: 'لا يمكنك تعطيل حسابك أنت' });
      return;
    }
    if (await roleHasPermission(db, target.role_id, 'admin.users')) {
      const others = await activeUsersWithPermission(db, pid, 'admin.users', targetId);
      if (others.length === 0) {
        res.status(409).json({ error: 'LAST_ADMIN', message: 'لا يمكن تعطيل آخر مدير نشط يملك إدارة المستخدمين' });
        return;
      }
    }
    const blockers = await deactivationBlockers(db, pid, targetId);
    if (blockers.length > 0) {
      res.status(409).json({ error: 'DEACTIVATE_BLOCKED', message: `لا يمكن تعطيل المستخدم — ${blockers.join('؛ ')}`, blockers });
      return;
    }
  }
  const before = { isActive: Boolean(target.is_active), roleId: target.role_id, fullName: target.full_name };
  await withTransaction(async () => {
    const db = getDb();
    if (isActive !== undefined) {
      await db.prepare('UPDATE users SET is_active = ? WHERE id = ? AND property_id = ?').run(isActive ? true : false, targetId, pid);
    }
    if (roleId !== undefined) {
      await db.prepare('UPDATE users SET role_id = ? WHERE id = ? AND property_id = ?').run(Number(roleId), targetId, pid);
    }
    if (fullName !== undefined) {
      await db.prepare('UPDATE users SET full_name = ? WHERE id = ? AND property_id = ?').run(String(fullName), targetId, pid);
    }
    if (password) {
      await db.prepare('UPDATE users SET password_hash = ? WHERE id = ? AND property_id = ?').run(hashPassword(String(password)), targetId, pid);
    }
    // QA 2026-12-25: a password reset / deactivation must kill live
    // sessions — otherwise a stolen token kept working for 7 days
    // after the reset, and a deactivated-then-reactivated user's old
    // token resurrected. (Role changes need no revocation: permissions
    // are re-read from the DB on every request.)
    if (password || isActive === false) {
      await db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(nowSql(), targetId);
    }
    await writeAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'USER_UPDATED',
      entityType: 'USER',
      entityId: targetId,
      before,
      after: { isActive, roleId, fullName }
    });
    if (roleId !== undefined && Number(roleId) !== target.role_id) {
      await writeRoleChangeLog(db, {
        propertyId: pid, actorId: req.user!.id, targetType: 'USER', targetId,
        targetLabel: target.username, changeKind: 'USER_ROLE_CHANGED',
        detailAr: `غيّر دور المستخدم ${target.username} إلى ${newRole!.name_ar}`
      });
    }
    if (isActive !== undefined && Boolean(isActive) !== Boolean(target.is_active)) {
      await writeRoleChangeLog(db, {
        propertyId: pid, actorId: req.user!.id, targetType: 'USER', targetId,
        targetLabel: target.username, changeKind: isActive ? 'USER_REACTIVATED' : 'USER_DEACTIVATED',
        detailAr: isActive ? `أعاد تفعيل المستخدم ${target.username}` : `عطّل المستخدم ${target.username}`
      });
    }
  });
  res.json({ ok: true });
});

// Explicit deactivate / reactivate (same guards as PATCH).
authRouter.post('/admin/users/:id/deactivate', requireAuth, requirePermission('users.manage', 'admin.users'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const targetId = Number(req.params.id);
  const target = await db.prepare('SELECT * FROM users WHERE id = ? AND property_id = ?').get(targetId, pid) as
    | { id: number; username: string; role_id: number; is_active: number }
    | undefined;
  if (!target) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'المستخدم غير موجود' });
    return;
  }
  if (!target.is_active) {
    res.json({ ok: true, alreadyInactive: true });
    return;
  }
  if (targetId === req.user!.id) {
    res.status(403).json({ error: 'SELF_DEACTIVATE', message: 'لا يمكنك تعطيل حسابك أنت' });
    return;
  }
  if (await roleHasPermission(db, target.role_id, 'admin.users')) {
    const others = await activeUsersWithPermission(db, pid, 'admin.users', targetId);
    if (others.length === 0) {
      res.status(409).json({ error: 'LAST_ADMIN', message: 'لا يمكن تعطيل آخر مدير نشط يملك إدارة المستخدمين' });
      return;
    }
  }
  const blockers = await deactivationBlockers(db, pid, targetId);
  if (blockers.length > 0) {
    res.status(409).json({ error: 'DEACTIVATE_BLOCKED', message: `لا يمكن تعطيل المستخدم — ${blockers.join('؛ ')}`, blockers });
    return;
  }
  await withTransaction(async () => {
    const db = getDb();
    await db.prepare('UPDATE users SET is_active = false WHERE id = ? AND property_id = ?').run(targetId, pid);
    await db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(nowSql(), targetId);
    await writeAuditLog(db, {
      propertyId: pid, userId: req.user!.id, username: req.user!.username,
      action: 'USER_UPDATED', entityType: 'USER', entityId: targetId,
      before: { isActive: true }, after: { isActive: false }
    });
    await writeRoleChangeLog(db, {
      propertyId: pid, actorId: req.user!.id, targetType: 'USER', targetId,
      targetLabel: target.username, changeKind: 'USER_DEACTIVATED',
      detailAr: `عطّل المستخدم ${target.username}`
    });
  });
  res.json({ ok: true });
});

authRouter.post('/admin/users/:id/reactivate', requireAuth, requirePermission('users.manage', 'admin.users'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const targetId = Number(req.params.id);
  const target = await db.prepare('SELECT * FROM users WHERE id = ? AND property_id = ?').get(targetId, pid) as
    | { id: number; username: string; is_active: number }
    | undefined;
  if (!target) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'المستخدم غير موجود' });
    return;
  }
  await withTransaction(async () => {
    const db = getDb();
    await db.prepare('UPDATE users SET is_active = true WHERE id = ? AND property_id = ?').run(targetId, pid);
    await writeAuditLog(db, {
      propertyId: pid, userId: req.user!.id, username: req.user!.username,
      action: 'USER_UPDATED', entityType: 'USER', entityId: targetId,
      before: { isActive: false }, after: { isActive: true }
    });
    await writeRoleChangeLog(db, {
      propertyId: pid, actorId: req.user!.id, targetType: 'USER', targetId,
      targetLabel: target.username, changeKind: 'USER_REACTIVATED',
      detailAr: `أعاد تفعيل المستخدم ${target.username}`
    });
  });
  res.json({ ok: true });
});

// ===== ROLES & PERMISSIONS (manager decides, editable — not hard-coded) =====
// The MANAGER has ALL permissions open by default (seed + migration
// 012 backfill). From the Admin page the manager can tick permissions
// on/off per role. Guard: nobody can remove 'admin.users' from their
// OWN role — that would lock permission management itself away.
authRouter.get('/admin/roles', requireAuth, requirePermission('roles.view', 'roles.manage', 'admin.users'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const roles = await db.prepare('SELECT * FROM roles ORDER BY id ASC').all() as Array<{ id: number; code: string; name_ar: string; name_en: string }>;
  const permissions = await db.prepare('SELECT * FROM permissions ORDER BY module, code').all();
  const links = await db.prepare('SELECT role_id, permission_id FROM role_permissions').all() as Array<{ role_id: number; permission_id: number }>;
  const byRole: Record<number, number[]> = {};
  for (const l of links) {
    (byRole[l.role_id] ||= []).push(l.permission_id);
  }
  const counts = await db
    .prepare('SELECT role_id, COUNT(*) AS c FROM users WHERE is_active = true GROUP BY role_id')
    .all() as Array<{ role_id: number; c: number }>;
  const memberCount: Record<number, number> = {};
  for (const c of counts) memberCount[c.role_id] = Number(c.c);
  res.json({ roles: roles.filter((r) => r.code !== 'OWNER').map((r) => ({ ...r, permissionIds: byRole[r.id] || [], memberCount: memberCount[r.id] || 0 })), permissions });
});

// Permission catalog grouped by module (for the roles matrix).
authRouter.get('/admin/permissions', requireAuth, requirePermission('roles.view', 'roles.manage', 'admin.users'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const permissions = await db.prepare('SELECT * FROM permissions ORDER BY module, code').all() as Array<{ module: string }>;
  const grouped: Record<string, Array<unknown>> = {};
  for (const p of permissions) (grouped[p.module] ||= []).push(p);
  res.json({ permissions, grouped });
});

// Readable change log for the Roles page "سجل التغييرات" tab.
authRouter.get('/admin/roles/changes', requireAuth, requirePermission('roles.view', 'roles.manage', 'admin.users'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const where = ['rcl.property_id = ?'];
  const params: Array<string | number> = [pid];
  if (req.query.targetType) {
    where.push('target_type = ?');
    params.push(String(req.query.targetType));
  }
  if (req.query.targetId) {
    where.push('target_id = ?');
    params.push(Number(req.query.targetId));
  }
  if (req.query.actorId) {
    where.push('actor_id = ?');
    params.push(Number(req.query.actorId));
  }
  const rows = await db
    .prepare(
      `SELECT rcl.*, u.username AS actor_username, u.full_name AS actor_name
       FROM role_change_logs rcl LEFT JOIN users u ON u.id = rcl.actor_id
       WHERE ${where.join(' AND ')} ORDER BY rcl.id DESC LIMIT 200`
    )
    .all(...params);
  res.json({ changes: rows });
});

authRouter.post('/admin/roles', requireAuth, requirePermission('roles.manage', 'admin.users'), async (req: AuthedRequest, res) => {
  const { code, nameAr, nameEn, description } = req.body || {};
  const cleanCode = String(code || '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*$/.test(cleanCode)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'code must be UPPER_SNAKE (e.g. NIGHT_SHIFT_LEAD)' });
    return;
  }
  if (!nameAr || !nameEn) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'nameAr and nameEn are required' });
    return;
  }
  const db = getDb();
  const pid = req.user!.propertyId;
  const dup = await db.prepare('SELECT id FROM roles WHERE code = ?').get(cleanCode) as { id: number } | undefined;
  if (dup) {
    res.status(409).json({ error: 'ROLE_CODE_DUPLICATE', message: `الدور ${cleanCode} موجود بالفعل` });
    return;
  }
  const id = await withTransaction(async () => {
    const db = getDb();
    const r = await db
      .prepare(`INSERT INTO roles (code, name_ar, name_en, description, is_system) VALUES (?, ?, ?, ?, false)`)
      .run(cleanCode, String(nameAr), String(nameEn), String(description || ''));
    const roleId = Number(r.lastInsertRowid);
    await writeAuditLog(db, {
      propertyId: pid, userId: req.user!.id, username: req.user!.username,
      action: 'ROLE_CREATED', entityType: 'ROLE', entityId: roleId,
      after: { code: cleanCode, nameAr, nameEn }
    });
    await writeRoleChangeLog(db, {
      propertyId: pid, actorId: req.user!.id, targetType: 'ROLE', targetId: roleId,
      targetLabel: String(nameAr), changeKind: 'ROLE_CREATED',
      detailAr: `أنشأ الدور ${String(nameAr)} (${cleanCode})`
    });
    return roleId;
  });
  res.status(201).json({ id });
});

authRouter.put('/admin/roles/:id', requireAuth, requirePermission('roles.manage', 'admin.users'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const roleId = Number(req.params.id);
  const { code, nameAr, nameEn, description } = req.body || {};
  const role = await db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId) as
    | { id: number; code: string; name_ar: string; name_en: string; description: string; is_system: number }
    | undefined;
  if (!role) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'الدور غير موجود' });
    return;
  }
  let newCode = role.code;
  if (code !== undefined && String(code).trim().toUpperCase() !== role.code) {
    if (role.is_system) {
      res.status(403).json({ error: 'SYSTEM_ROLE_CODE_LOCKED', message: 'لا يمكن تغيير كود دور نظامي' });
      return;
    }
    newCode = String(code).trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]*$/.test(newCode)) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'code must be UPPER_SNAKE' });
      return;
    }
    const dup = await db.prepare('SELECT id FROM roles WHERE code = ? AND id != ?').get(newCode, roleId) as { id: number } | undefined;
    if (dup) {
      res.status(409).json({ error: 'ROLE_CODE_DUPLICATE', message: `الدور ${newCode} موجود بالفعل` });
      return;
    }
  }
  const before = { code: role.code, nameAr: role.name_ar, nameEn: role.name_en, description: role.description };
  await withTransaction(async () => {
    const db = getDb();
    await db.prepare('UPDATE roles SET code = ?, name_ar = ?, name_en = ?, description = ? WHERE id = ?').run(
      newCode,
      nameAr !== undefined ? String(nameAr) : role.name_ar,
      nameEn !== undefined ? String(nameEn) : role.name_en,
      description !== undefined ? String(description) : role.description,
      roleId
    );
    await writeAuditLog(db, {
      propertyId: pid, userId: req.user!.id, username: req.user!.username,
      action: 'ROLE_UPDATED', entityType: 'ROLE', entityId: roleId,
      before, after: { code: newCode, nameAr, nameEn, description }
    });
    await writeRoleChangeLog(db, {
      propertyId: pid, actorId: req.user!.id, targetType: 'ROLE', targetId: roleId,
      targetLabel: nameAr !== undefined ? String(nameAr) : role.name_ar, changeKind: 'ROLE_UPDATED',
      detailAr: `عدّل الدور ${role.name_ar} (${role.code})`
    });
  });
  res.json({ ok: true });
});

authRouter.delete('/admin/roles/:id', requireAuth, requirePermission('roles.manage', 'admin.users'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const roleId = Number(req.params.id);
  const role = await db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId) as
    | { id: number; code: string; name_ar: string; is_system: number }
    | undefined;
  if (!role) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'الدور غير موجود' });
    return;
  }
  if (role.is_system) {
    res.status(403).json({ error: 'SYSTEM_ROLE_PROTECTED', message: 'لا يمكن حذف دور نظامي' });
    return;
  }
  const members = await db.prepare('SELECT username, full_name FROM users WHERE role_id = ? AND is_active = true').all(roleId) as Array<{ username: string; full_name: string }>;
  if (members.length > 0) {
    res.status(409).json({
      error: 'ROLE_HAS_MEMBERS',
      message: `لا يمكن حذف الدور — لديه ${members.length} عضو نشط: ${members.map((m) => m.full_name || m.username).join('، ')}`,
      members
    });
    return;
  }
  await withTransaction(async () => {
    const db = getDb();
    await db.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(roleId);
    await db.prepare('DELETE FROM roles WHERE id = ?').run(roleId);
    await writeAuditLog(db, {
      propertyId: pid, userId: req.user!.id, username: req.user!.username,
      action: 'ROLE_DELETED', entityType: 'ROLE', entityId: roleId,
      before: { code: role.code, nameAr: role.name_ar }
    });
    await writeRoleChangeLog(db, {
      propertyId: pid, actorId: req.user!.id, targetType: 'ROLE', targetId: roleId,
      targetLabel: role.name_ar, changeKind: 'ROLE_DEACTIVATED',
      detailAr: `حذف الدور ${role.name_ar} (${role.code})`
    });
  });
  res.json({ ok: true });
});

authRouter.put('/admin/roles/:roleId/permissions', requireAuth, requirePermission('roles.manage', 'admin.users'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const roleId = Number(req.params.roleId);
  const { permissionIds } = req.body || {};
  if (!Array.isArray(permissionIds)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'permissionIds array is required' });
    return;
  }
  const role = await db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId) as { id: number; code: string; name_ar: string } | undefined;
  if (!role) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Role not found' });
    return;
  }
  const valid = await db.prepare('SELECT id, code FROM permissions').all() as Array<{ id: number; code: string }>;
  const validIds = new Set(valid.map((p) => p.id));
  const wanted = [...new Set(permissionIds.map((x: unknown) => Number(x)).filter((n: number) => validIds.has(n)))];
  const adminUsersId = valid.find((p) => p.code === 'admin.users')?.id;
  // Self-lockout guard: removing admin.users from your own role would
  // make the permissions screen unreachable for you.
  if (roleId === req.user!.roleId && adminUsersId && !wanted.includes(adminUsersId)) {
    res.status(403).json({ error: 'SELF_LOCKOUT', message: 'لا يمكنك إزالة صلاحية إدارة المستخدمين من دورك أنت — ستحرم نفسك من إدارة الصلاحيات' });
    return;
  }
  // Last-roles-manager guard: the system must never lose every holder
  // of roles.manage.
  const rolesManageId = valid.find((p) => p.code === 'roles.manage')?.id;
  const beforeIds = (await db.prepare('SELECT permission_id FROM role_permissions WHERE role_id = ?').all(roleId) as Array<{ permission_id: number }>).map((r) => r.permission_id);
  if (rolesManageId && beforeIds.includes(rolesManageId) && !wanted.includes(rolesManageId)) {
    const otherHolders = await db
      .prepare(`SELECT COUNT(*) AS c FROM role_permissions WHERE permission_id = ? AND role_id != ?`)
      .get(rolesManageId, roleId) as { c: number };
    if (Number(otherHolders.c || 0) === 0) {
      res.status(403).json({ error: 'LAST_ROLES_MANAGER', message: 'لا يمكن إزالة إدارة الأدوار من آخر دور يملكها — سيُقفل النظام على الجميع' });
      return;
    }
  }
  const codeById = new Map(valid.map((p) => [p.id, p.code]));
  const granted = wanted.filter((id) => !beforeIds.includes(id));
  const revoked = beforeIds.filter((id) => !wanted.includes(id));
  await withTransaction(async () => {
    const db = getDb();
    await db.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(roleId);
    for (const pid of wanted) {
      await db.prepare('INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?) RETURNING role_id').run(roleId, pid);
    }
    await writeAuditLog(db, {
      propertyId: req.user!.propertyId,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'ROLE_PERMISSIONS_UPDATED',
      entityType: 'ROLE',
      entityId: roleId,
      before: { roleCode: role.code, permissionIds: beforeIds },
      after: { roleCode: role.code, permissionIds: wanted, granted: granted.map((id) => codeById.get(id)), revoked: revoked.map((id) => codeById.get(id)) }
    });
    for (const id of granted) {
      await writeRoleChangeLog(db, {
        propertyId: req.user!.propertyId, actorId: req.user!.id, targetType: 'PERMISSION', targetId: id,
        targetLabel: role.name_ar, changeKind: 'PERMISSION_GRANTED',
        detailAr: `أضاف صلاحية ${codeById.get(id)} لدور ${role.name_ar}`
      });
    }
    for (const id of revoked) {
      await writeRoleChangeLog(db, {
        propertyId: req.user!.propertyId, actorId: req.user!.id, targetType: 'PERMISSION', targetId: id,
        targetLabel: role.name_ar, changeKind: 'PERMISSION_REVOKED',
        detailAr: `أزال صلاحية ${codeById.get(id)} من دور ${role.name_ar}`
      });
    }
  });
  res.json({ ok: true, permissionCount: wanted.length });
});

authRouter.get('/admin/audit-logs', requireAuth, requirePermission('admin.audit'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  // Audit log filters (program item 19, GAP §19): entity type + action
  // dropdowns (values actually present in this property's log), free-text
  // search, numbered pagination — all server-side. The audit logic and
  // permissions themselves are unchanged.
  const entityType = req.query.entity_type ? String(req.query.entity_type) : '';
  const action = req.query.action ? String(req.query.action) : '';
  const q = req.query.q ? String(req.query.q).trim() : '';
  const { limit: pageSize, page, offset } = pageParams(req.query as Record<string, unknown>, { defaultLimit: 30, maxLimit: 100, limitKey: 'pageSize' });

  const where = ['property_id = ?'];
  const params: (string | number)[] = [pid];
  if (entityType) { where.push('entity_type = ?'); params.push(entityType); }
  if (action) { where.push('action = ?'); params.push(action); }
  if (q) {
    // Escape LIKE wildcards so a search for '100%' does not match '1000'.
    const escaped = q.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
    const like = `%${escaped}%`;
    where.push(`(lower(username) LIKE lower(?) ESCAPE '\\' OR lower(action) LIKE lower(?) ESCAPE '\\' OR lower(entity_type) LIKE lower(?) ESCAPE '\\' OR lower(entity_id) LIKE lower(?) ESCAPE '\\' OR lower(reason) LIKE lower(?) ESCAPE '\\')`);
    params.push(like, like, like, like, like);
  }
  const whereSql = where.join(' AND ');

  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM audit_logs WHERE ${whereSql}`)
    .get(...params) as { cnt: number };
  const total = Number(totalRow?.cnt || 0);
  const logs = await db
    .prepare(`SELECT * FROM audit_logs WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, offset);
  const entityTypes = (
    await db.prepare('SELECT DISTINCT entity_type AS v FROM audit_logs WHERE property_id = ? ORDER BY v').all(pid) as Array<{ v: string }>
  ).map((r) => r.v);
  const actions = (
    await db.prepare('SELECT DISTINCT action AS v FROM audit_logs WHERE property_id = ? ORDER BY v').all(pid) as Array<{ v: string }>
  ).map((r) => r.v);
  res.json({ logs, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)), entityTypes, actions });
});
