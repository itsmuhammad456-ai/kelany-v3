-- Migration 099 (PG twin): laundry collects into its OWN container.
-- Unlink the shared base-currency cash container from LAUNDRY that
-- 098 created; foreign containers and CNT-LAUNDRY-CASH stay linked.
DELETE FROM payment_method_containers pmc
USING cash_containers cc, cash_boxes lb
WHERE pmc.method_code = 'CASH'
  AND pmc.department = 'LAUNDRY'
  AND cc.id = pmc.container_id
  AND lb.property_id = pmc.property_id
  AND lb.code = 'CB-LAUNDRY'
  AND cc.kind = 'CASH'
  AND cc.code <> 'CNT-LAUNDRY-CASH'
  AND UPPER(cc.currency) = UPPER(lb.currency);
