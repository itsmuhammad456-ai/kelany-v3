import fs from 'node:fs';
import path from 'node:path';
import { getDb } from './pg.ts';
import { resolveServerPath } from '../utils/paths.ts';

const MIGRATIONS_DIR = resolveServerPath('db', 'migrations-pg');

interface PgMigrationFile {
  file: string;
  name: string;
  ids: string[];
}

const FILES: PgMigrationFile[] = [
  {
    file: 'schema-a.sql',
    name: 'schema-a.sql',
    ids: Array.from({ length: 21 }, (_, i) => String(i + 1).padStart(3, '0')),
  },
  {
    file: 'schema-b.sql',
    name: 'schema-b.sql',
    ids: Array.from({ length: 21 }, (_, i) => String(i + 22).padStart(3, '0')),
  },
  {
    file: 'schema-c.sql',
    name: 'schema-c.sql',
    ids: Array.from({ length: 7 }, (_, i) => String(i + 43).padStart(3, '0')),
  },
  {
    // Migration 050 (assistant_corrections) ships separately: schema-c.sql
    // is not idempotent, and the live cloud ledger already holds 001-049,
    // so 050 must apply alone (see schema-d.sql header).
    file: 'schema-d.sql',
    name: 'schema-d.sql',
    ids: ['050'],
  },
  {
    // Migration 051 (cron_runs, Vercel batch 4) ships separately for
    // the same reason: the live cloud ledger holds 001-050, so 051
    // must apply alone (see schema-e.sql header).
    file: 'schema-e.sql',
    name: 'schema-e.sql',
    ids: ['051'],
  },
  {
    // Migration 052 (live_version, Vercel batch 5) ships separately
    // for the same reason: the live cloud ledger holds 001-051, so
    // 052 must apply alone (see schema-f.sql header).
    file: 'schema-f.sql',
    name: 'schema-f.sql',
    ids: ['052'],
  },
  {
    // Migration 053 (tentative bookings + extra beds, batch A) ships
    // separately for the same reason: the live cloud ledger holds
    // 001-052, so 053 must apply alone (see schema-g.sql header).
    file: 'schema-g.sql',
    name: 'schema-g.sql',
    ids: ['053'],
  },
  {
    // Migration 054 (tentative confirmation deadline, batch C) ships
    // separately for the same reason: the live cloud ledger holds
    // 001-053, so 054 must apply alone (see schema-h.sql header).
    file: 'schema-h.sql',
    name: 'schema-h.sql',
    ids: ['054'],
  },
  {
    // Migration 055 (guest marital status, Batch B) ships separately
    // for the same reason: the live cloud ledger holds 001-054, so
    // 055 must apply alone (see schema-i.sql header).
    file: 'schema-i.sql',
    name: 'schema-i.sql',
    ids: ['055'],
  },
  {
    // Migration 056 (device attendance / Hikvision) ships separately
    // for the same reason: the live cloud ledger holds 001-055, so
    // 056 must apply alone (see schema-j.sql header).
    file: 'schema-j.sql',
    name: 'schema-j.sql',
    ids: ['056'],
  },
  {
    // Migration 057 (leave policies + shift types) ships separately:
    // the live cloud ledger holds 001-056, so 057 must apply alone.
    file: 'schema-k.sql',
    name: 'schema-k.sql',
    ids: ['057'],
  },
  {
    // Migration 058 (extra shifts / shift coverage) ships separately:
    // the live cloud ledger holds 001-057, so 058 must apply alone.
    file: 'schema-l.sql',
    name: 'schema-l.sql',
    ids: ['058'],
  },
  {
    // Migration 059 (attendance control permissions) ships separately.
    file: 'schema-m.sql',
    name: 'schema-m.sql',
    ids: ['059'],
  },
  {
    // Migration 060 (earned-days advance cap + late waiver).
    file: 'schema-n.sql',
    name: 'schema-n.sql',
    ids: ['060'],
  },
  {
    // Migration 061 (remove QR attendance) ships separately:
    // the live cloud ledger holds 001-060, so 061 must apply alone.
    file: 'schema-o.sql',
    name: 'schema-o.sql',
    ids: ['061'],
  },
  {
    // Migration 062 (speed indexes, batch B) ships separately:
    // the live cloud ledger holds 001-061, so 062 must apply alone.
    file: 'schema-p.sql',
    name: 'schema-p.sql',
    ids: ['062'],
  },
  {
    // Migration 063 (training mode) ships separately:
    // the live cloud ledger holds 001-062, so 063 must apply alone.
    file: 'schema-q.sql',
    name: 'schema-q.sql',
    ids: ['063'],
  },
  {
    // Migration 064 (e-invoice ETA format/export) ships separately:
    // the live cloud ledger holds 001-063, so 064 must apply alone.
    file: 'schema-r.sql',
    name: 'schema-r.sql',
    ids: ['064'],
  },
  {
    // Migration 065 (owner/partner periodic reports) ships separately:
    // the live cloud ledger holds 001-064, so 065 must apply alone.
    file: 'schema-s.sql',
    name: 'schema-s.sql',
    ids: ['065'],
  },
  {
    // Migration 066 (inventory low-stock + purchase requests).
    file: 'schema-t.sql',
    name: 'schema-t.sql',
    ids: ['066'],
  },
  {
    // Migration 067 (shift handover snapshots) ships separately:
    // the live cloud ledger holds 001-066, so 067 must apply alone.
    file: 'schema-u.sql',
    name: 'schema-u.sql',
    ids: ['067'],
  },
  {
    // Migration 068 (automatic backup + tested restore) ships
    // separately: the live cloud ledger holds 001-067, so 068 must
    // apply alone (see schema-v.sql header).
    file: 'schema-v.sql',
    name: 'schema-v.sql',
    ids: ['068'],
  },
  {
    // Migration 069 (role-team scoping) ships separately:
    // the live cloud ledger holds 001-068, so 069 must apply alone.
    file: 'schema-w.sql',
    name: 'schema-w.sql',
    ids: ['069'],
  },
  {
    // Migration 070 (atomic document sequences, QA torture
    // 2026-12-23) ships separately: live ledger holds 001-069.
    file: 'schema-x.sql',
    name: 'schema-x.sql',
    ids: ['070'],
  },
  {
    // Migration 071 (night audit / day close) ships separately:
    // the live cloud ledger holds 001-070, so 071 must apply alone.
    file: 'schema-y.sql',
    name: 'schema-y.sql',
    ids: ['071'],
  },
  {
    // Migration 072 (guest WhatsApp queue) ships separately:
    // the live cloud ledger holds 001-071, so 072 must apply alone.
    file: 'schema-z.sql',
    name: 'schema-z.sql',
    ids: ['072'],
  },
  {
    // Migration 073 (seasonal rates & offers) ships separately:
    // the live cloud ledger holds 001-072, so 073 must apply alone.
    file: 'schema-aa.sql',
    name: 'schema-aa.sql',
    ids: ['073'],
  },
  {
    // Migration 074 (maintenance faults) ships separately:
    // the live cloud ledger holds 001-073, so 074 must apply alone.
    file: 'schema-ab.sql',
    name: 'schema-ab.sql',
    ids: ['074'],
  },
  {
    // Migration 075 (room photos permission) ships separately:
    // the live cloud ledger holds 001-074, so 075 must apply alone.
    file: 'schema-ac.sql',
    name: 'schema-ac.sql',
    ids: ['075'],
  },
  {
    // Migration 076 (guest reviews after checkout) ships separately:
    // the live cloud ledger holds 001-075, so 076 must apply alone.
    // (Letter sequence: schema-y..schema-ac, then schema-ad.)
    file: 'schema-ad.sql',
    name: 'schema-ad.sql',
    ids: ['076'],
  },
  {
    // Migration 077 (perf: journal_lines entry index) ships
    // separately: live ledger holds 001-076, so 077 applies alone.
    file: 'schema-ae.sql',
    name: 'schema-ae.sql',
    ids: ['077'],
  },
  {
    // Migration 079 (QA 2026-12-26): schema-q.sql (063) shipped
    // empty — training_workspaces never existed on Postgres and
    // the training guard fail-closed every write on a fresh PG
    // database. Live ledger already holds 063, so the table is
    // created IF NOT EXISTS here; the file also carries the PG
    // half of SQLite 078 (direct-booking collection mode).
    file: 'schema-af.sql',
    name: 'schema-af.sql',
    ids: ['079'],
  },
  {
    // Migration 080 (QA 2026-12-26): remove the re-created QR scan
    // permission (061 removed it, 069 brought it back; unused).
    file: 'schema-ag.sql',
    name: 'schema-ag.sql',
    ids: ['080'],
  },
  {
    // Migration 082 (QA27 2026-12-27): settings-mid-flight snapshots
    // on stays + approval_requests (schema-ah.sql).
    file: 'schema-ah.sql',
    name: 'schema-ah.sql',
    ids: ['082'],
  },
  {
    // Migration 085 (QA 2026-12-27): cross-instance restore gate
    // table (lease claim) so two Vercel instances cannot restore
    // over each other. (Renamed schema-ai at merge: schema-ah was
    // taken by migration 082 in the same round.)
    file: 'schema-ai.sql',
    name: 'schema-ai.sql',
    ids: ['085'],
  },
  {
    // Migration 086 (QA 2026-12-27, perf): report/dashboard date
    // indexes only. Named by round to avoid letter-sequence
    // collisions with parallel QA teams (081-085 reserved).
    file: 'schema-qa27-perf.sql',
    name: 'schema-qa27-perf.sql',
    ids: ['086'],
  },
  {
    // Migration 087: short-code pairing for the attendance sync
    // agent (device_pairing_codes, schema-aj.sql).
    file: 'schema-aj.sql',
    name: 'schema-aj.sql',
    ids: ['087'],
  },
  {
    // Migration 088: guest service portal QR (guest_portal_tokens +
    // guest_service_requests, schema-ak.sql).
    file: 'schema-ak.sql',
    name: 'schema-ak.sql',
    ids: ['088'],
  },
  {
    // Migration 089: editable guest-portal service catalog
    // (guest_portal_services, schema-al.sql).
    file: 'schema-al.sql',
    name: 'schema-al.sql',
    ids: ['089'],
  },
  {
    // Migration 090: guest voice call to reception (WebRTC
    // signalling tables guest_portal_calls + _signals, schema-am.sql).
    file: 'schema-am.sql',
    name: 'schema-am.sql',
    ids: ['090'],
  },
  {
    // Migration 091: receptionist shift gate (one OPEN shift per
    // property unique index + fb.operate for RECEPTIONIST, schema-an.sql).
    file: 'schema-an.sql',
    name: 'schema-an.sql',
    ids: ['091'],
  },
  {
    // Migration 092: buffet & laundry payments in enabled currencies
    // (pay_* FX columns on pos_orders / laundry_orders /
    // staff_buffet_payments / fb_credit_payments, schema-ao.sql).
    file: 'schema-ao.sql',
    name: 'schema-ao.sql',
    ids: ['092'],
  },
  {
    // Migration 093: QA28 roles round (reception policy-bound cancel,
    // owner guest-file revoke, OWNER_CASH_MOVEMENT approval rule).
    file: 'schema-ap.sql',
    name: 'schema-ap.sql',
    ids: ['093'],
  },
  {
    // Migration 094: tours catalog + direct-collection FX freeze +
    // supplier snapshot on tour_bookings (schema-aq.sql).
    file: 'schema-aq.sql',
    name: 'schema-aq.sql',
    ids: ['094'],
  },
  {
    // Migration 095: monthly essentials (monthly_essential_items /
    // _entries / _payments, schema-ar.sql).
    file: 'schema-ar.sql',
    name: 'schema-ar.sql',
    ids: ['095'],
  },
  {
    // Migration 096: assistant learning v2 (governed learning:
    // PENDING employee proposals, preferences, operating rules,
    // feedback, learning audit, aggregate usage stats, schema-as.sql).
    file: 'schema-as.sql',
    name: 'schema-as.sql',
    ids: ['096'],
  },
  {
    // Migration 097: Kelany 1 tours migration — historical amounts on
    // the row, no journals; open dues only (schema-at.sql).
    file: 'schema-at.sql',
    name: 'schema-at.sql',
    ids: ['097'],
  },
  {
    // Migration 098: payment methods linked to containers + laundry
    // box/container (schema-au.sql).
    file: 'schema-au.sql',
    name: 'schema-au.sql',
    ids: ['098'],
  },
  {
    // Migration 099: laundry own-container link cleanup (schema-av.sql).
    file: 'schema-av.sql',
    name: 'schema-av.sql',
    ids: ['099'],
  },
  {
    // Migration 100: payment hierarchy — InstaPay merged into the
    // bank account, EGP/USD only, no cheque (schema-aw.sql).
    file: 'schema-aw.sql',
    name: 'schema-aw.sql',
    ids: ['100'],
  },
  {
    // Migration 101: USD bank (Booking) account links to FRONT_DESK
    // only — never buffet/laundry/tours (schema-ax.sql).
    file: 'schema-ax.sql',
    name: 'schema-ax.sql',
    ids: ['101'],
  },
  {
    // Migration 102: sync-agent heartbeat vs fingerprint-terminal
    // readability, last punch/error/transport (schema-ay.sql).
    file: 'schema-ay.sql',
    name: 'schema-ay.sql',
    ids: ['102'],
  },
  {
    // Migration 103: QA0101 perf — stored guest-search columns
    // maintained by trigger (schema-az.sql).
    file: 'schema-az.sql',
    name: 'schema-az.sql',
    ids: ['103'],
  },
  {
    // Migration 104: Muhammad decisions 2027-01-02 (schema-ba.sql).
    file: 'schema-ba.sql',
    name: 'schema-ba.sql',
    ids: ['104'],
  },
  {
    // Migration 105: direct device HTTP Listening push (schema-bb.sql).
    file: 'schema-bb.sql',
    name: 'schema-bb.sql',
    ids: ['105'],
  },
  {
    // Migration 106: delete test unmapped punches (schema-bc.sql).
    file: 'schema-bc.sql',
    name: 'schema-bc.sql',
    ids: ['106'],
  },
];

export async function runPgMigrations(): Promise<string[]> {
  const db = getDb();

  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  const appliedRows = await db
    .prepare('SELECT id FROM schema_migrations')
    .all();
  const appliedSet = new Set<string>(appliedRows.map((r: any) => r.id as string));

  const newlyApplied: string[] = [];

  for (const { file, name, ids } of FILES) {
    const missing = ids.filter((id) => !appliedSet.has(id));
    if (missing.length === 0) continue;

    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    await db.exec(sql);

    for (const id of missing) {
      await db
        .prepare('INSERT INTO schema_migrations (id, name) VALUES (?, ?)')
        .run(id, name);
      appliedSet.add(id);
      newlyApplied.push(id);
    }
  }

  return newlyApplied;
}
