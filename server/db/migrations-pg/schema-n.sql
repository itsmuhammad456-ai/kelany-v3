-- Migration 060 — earned-days advance cap + optional late deduction.
-- Ships alone: live ledger holds 001-059.
ALTER TABLE employee_advances ADD COLUMN IF NOT EXISTS earned_period_month text NOT NULL DEFAULT '';
ALTER TABLE employee_advances ADD COLUMN IF NOT EXISTS earned_days_at_request numeric NOT NULL DEFAULT 0;
ALTER TABLE employee_advances ADD COLUMN IF NOT EXISTS earned_cap_amount numeric NOT NULL DEFAULT 0;
ALTER TABLE employee_advances ADD COLUMN IF NOT EXISTS taken_before_amount numeric NOT NULL DEFAULT 0;
ALTER TABLE employee_advances ADD COLUMN IF NOT EXISTS cap_override boolean NOT NULL DEFAULT false;
ALTER TABLE employee_advances ADD COLUMN IF NOT EXISTS cap_override_reason text NOT NULL DEFAULT '';
ALTER TABLE payroll_entries ADD COLUMN IF NOT EXISTS advance_allocations_json text NOT NULL DEFAULT '[]';
ALTER TABLE payroll_entries ADD COLUMN IF NOT EXISTS early_departure_deduction numeric NOT NULL DEFAULT 0;
ALTER TABLE payroll_entries ADD COLUMN IF NOT EXISTS late_waived boolean NOT NULL DEFAULT false;
ALTER TABLE payroll_entries ADD COLUMN IF NOT EXISTS late_waiver_reason text NOT NULL DEFAULT '';
ALTER TABLE payroll_entries ADD COLUMN IF NOT EXISTS late_waived_by bigint;
ALTER TABLE payroll_entries ADD COLUMN IF NOT EXISTS late_waived_at text;

INSERT INTO permissions (code, module, name_ar, name_en) VALUES
  ('hr.advances.exceed_cap', 'hr', 'تجاوز حد السلفة المستحقة', 'Exceed Earned Advance Cap')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE r.code IN ('SYSTEM_ADMIN', 'HOTEL_MANAGER')
  AND p.code = 'hr.advances.exceed_cap'
ON CONFLICT DO NOTHING;
