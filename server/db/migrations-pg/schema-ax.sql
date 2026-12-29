-- Migration 101 — USD bank account belongs to accommodation only
-- (Muhammad, 2026-12-29). The Booking USD bank account was
-- auto-linked to every department, so «تحويل بنكي / إنستاباي»
-- appeared in the buffet/laundry/tours when USD was picked.
-- InstaPay is EGP-only; a USD transfer lands in the Booking dollar
-- account, an accommodation (FRONT_DESK) account only. Unlink every
-- USD bank link outside FRONT_DESK; balances, portions and history
-- are untouched.

DELETE FROM payment_method_containers pmc
USING cash_containers cc
WHERE cc.id = pmc.container_id AND cc.property_id = pmc.property_id
  AND pmc.method_code = 'BANK_INSTAPAY'
  AND pmc.department <> 'FRONT_DESK'
  AND cc.kind = 'BANK'
  AND UPPER(cc.currency) = 'USD';
