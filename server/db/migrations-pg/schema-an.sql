-- Migration 091: receptionist shift gate — one OPEN shift per
-- property (partial unique index, concurrency backstop) and
-- fb.operate for RECEPTIONIST (buffet orders are desk work, gated
-- by the open shift). Twin of 091_shift_gate.ts.

CREATE UNIQUE INDEX IF NOT EXISTS idx_fd_shifts_one_open
  ON fd_shifts(property_id) WHERE status = 'OPEN';

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE r.code = 'RECEPTIONIST' AND p.code = 'fb.operate'
ON CONFLICT DO NOTHING;
