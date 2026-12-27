import type { Migration } from '../connection.ts';

/**
 * Migration 082 — settings-mid-flight snapshots (QA27 2026-12-27).
 *
 * A stay froze its nightly rate and amounts, but NOT the policy that
 * produced them: changing tax/service/city/half-day/cancel/no-show
 * settings and then merely extending or editing the stay repriced the
 * WHOLE stay at the new policy (old nights included), and the
 * cancel/no-show fee was read from today's settings. These nullable
 * snapshot columns freeze the effective policy at booking creation;
 * NULL = legacy stay (tax/service/city/half-day derive from the stored
 * amounts, cancel/no-show fall back to current settings — the only
 * honest option for rows created before the snapshot existed).
 *
 * approval_requests likewise froze required_levels but not WHO may
 * decide: loosening SoD or changing the approver role after a request
 * was filed redirected/self-approved the pending request. Snapshot
 * the approver roles + effective SoD at creation.
 *
 * stays.channel_commission_rate_snapshot: commission 0 at booking
 * time was indistinguishable from "unknown", so check-in re-read the
 * channel's CURRENT commission and charged it retroactively.
 */
export const migration082: Migration = {
  id: '082',
  name: 'settings_midflight_snapshots',
  up: (db) => {
    const addColumn = (table: string, column: string, ddl: string) => {
      const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
        | { name: string }
        | undefined;
      if (!exists) return;
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    };
    for (const col of [
      'tax_rate_snapshot', 'service_rate_snapshot', 'city_tax_rate_snapshot',
      'half_day_percent_snapshot', 'cancel_free_days_snapshot',
      'cancel_fee_nights_snapshot', 'no_show_fee_nights_snapshot',
      'channel_commission_rate_snapshot'
    ]) {
      addColumn('stays', col, `${col} REAL`);
    }
    addColumn('approval_requests', 'approver_role_code_snapshot', 'approver_role_code_snapshot TEXT');
    addColumn('approval_requests', 'second_approver_role_code_snapshot', 'second_approver_role_code_snapshot TEXT');
    addColumn('approval_requests', 'require_sod_snapshot', 'require_sod_snapshot INTEGER');
  }
};
