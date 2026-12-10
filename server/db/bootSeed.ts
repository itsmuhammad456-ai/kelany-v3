import { getDb } from './pg.ts';
import { seedPgSkeleton } from './seed-pg.ts';

/**
 * Postgres boot-seed policy (Supabase cutover track).
 *
 * The cloud database is ALREADY populated (skeleton + real rooms +
 * real employees, all money zero) — a boot seed that ran against it
 * would risk touching real data. So the policy is:
 *
 * - Populated DB (a `properties` row exists) → NO seed at all.
 *   Boot proceeds; the app reads the existing data.
 * - Empty DB (no `properties` row) → seed SKELETON ONLY via
 *   seedPgSkeleton(): roles/permissions/users/chart of accounts/cash
 *   structure/settings/catalog — every money balance ZERO. It never
 *   creates test transactions, guests, bookings, payments, journals,
 *   rooms, or employees.
 *
 * The full test seed (seedPgDatabase, frozen at migration 042) is
 * NEVER run at boot. It exists only for local verification scratch
 * databases.
 */
export async function ensurePgSeeded(): Promise<'populated' | 'skeleton-seeded'> {
  const db = getDb();
  const existing = (await db
    .prepare('SELECT id FROM properties LIMIT 1')
    .get()) as { id: number } | undefined;
  if (existing) {
    console.log('[Kelany HMS] Postgres: existing data detected — boot seed skipped (populated DB).');
    return 'populated';
  }
  await seedPgSkeleton();
  console.log(
    '[Kelany HMS] Postgres: empty database — skeleton seed applied (zero test data, all balances 0).'
  );
  return 'skeleton-seeded';
}
