import type { Migration } from '../connection.ts';

/**
 * Migration 077 — performance: journal_lines entry index
 * (QA 2026-12-24, إدارة الأداء والسرعة).
 *
 * Measured on 6,001 journal entries / 12,005 lines: every GL query
 * that joins journal_entries -> journal_lines (owner report,
 * dashboard revenue/expense, trial balance, partner 2305) planned
 * as "SEARCH je ... | SCAN jl" because journal_lines only had
 * idx_jl_account(account_id) — no index on journal_entry_id. The
 * owner report took ~574ms for one month and ~3.6s for a year
 * locally; the dashboard ~838ms p50. The covering index below
 * (entry, account, debit, credit) makes those sums index-only.
 * The party index serves the partner-statement lookups
 * (party_type/party_id) in the owner report.
 * Indexes only; no data change. PG twin: schema-ae.sql.
 */
export const migration077: Migration = {
  id: '077',
  name: 'perf_journal_lines_index',
  up: (db) => {
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_jl_entry_account ON journal_lines(journal_entry_id, account_id, debit, credit)'
    );
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_jl_party ON journal_lines(party_type, party_id, journal_entry_id)'
    );
  }
};
