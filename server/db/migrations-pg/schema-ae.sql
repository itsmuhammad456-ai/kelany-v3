-- Migration 077 (performance: journal_lines entry index) ships
-- separately: the live cloud ledger holds 001-076, so 077 must apply
-- alone. Twin of server/db/migrations/077_perf_journal_lines_index.ts.
-- Measured QA 2026-12-24: GL joins journal_entries -> journal_lines
-- had no index on journal_entry_id (only idx_jl_account), so owner
-- report / dashboard / trial balance scanned journal_lines per
-- entry. Covering index makes the sums index-only on Postgres too.

CREATE INDEX IF NOT EXISTS idx_jl_entry_account
  ON journal_lines(journal_entry_id, account_id, debit, credit);
CREATE INDEX IF NOT EXISTS idx_jl_party
  ON journal_lines(party_type, party_id, journal_entry_id);
