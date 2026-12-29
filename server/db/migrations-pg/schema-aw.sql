-- Migration 100 (PG twin): payment hierarchy (Muhammad, 2026-12-29).
-- CB-MAIN is the mother safe for aggregation/display only; department
-- safes sit inside it. «النقدية المشتركة» -> «نقدي مصري»; each active
-- INSTAPAY container merges portion-by-portion into the same-currency
-- BANK account (the account carrying InstaPay) with a balanced
-- Dr bank / Cr InstaPay journal, then deactivates + unlinks; EGP bank
-- = «إنستاباي / تحويل بنكي», USD bank = «حساب بوكينج الدولاري»; a sole
-- Vodafone wallet -> «محفظة اتصالات كاش»; EUR zero containers unlink +
-- deactivate; EUR and kind-mismatched links removed; CHEQUE
-- deactivated; method order pinned. Totals preserved exactly.

UPDATE cash_boxes b
SET parent_box_id = m.id
FROM cash_boxes m
WHERE m.property_id = b.property_id AND m.code = 'CB-MAIN'
  AND b.id <> m.id AND b.parent_box_id IS NULL
  AND b.code IN ('CB-FD', 'CB-FB', 'CB-TOURS', 'CB-LAUNDRY');

UPDATE cash_containers
SET name_ar = 'نقدي مصري', name_en = 'Egyptian Cash'
WHERE kind = 'CASH' AND UPPER(currency) = 'EGP'
  AND (code = 'CNT-CB-FB' OR name_ar = 'النقدية المشتركة');

UPDATE cash_containers c
SET name_ar = 'إنستاباي / تحويل بنكي', name_en = 'InstaPay / Bank Transfer'
WHERE c.id = (
  SELECT b.id FROM cash_containers b
  WHERE b.property_id = c.property_id AND b.kind = 'BANK'
    AND UPPER(b.currency) = 'EGP' AND b.is_active = true
  ORDER BY CASE WHEN b.code = 'CNT-CB-BANK' THEN 0 ELSE 1 END, b.id ASC
  LIMIT 1
);

UPDATE cash_containers c
SET name_ar = 'حساب بوكينج الدولاري', name_en = 'Booking USD Account'
WHERE c.kind = 'BANK' AND UPPER(c.currency) = 'USD' AND c.is_active = true
  AND (
    c.code = 'CNT-USD-BANK'
    OR (SELECT COUNT(*) FROM cash_containers b
        WHERE b.property_id = c.property_id AND b.kind = 'BANK'
          AND UPPER(b.currency) = 'USD' AND b.is_active = true) = 1
  );

UPDATE cash_containers c
SET name_ar = 'محفظة اتصالات كاش', name_en = 'Etisalat Cash Wallet',
    provider = 'ETISALAT_CASH'
WHERE c.kind = 'WALLET' AND c.is_active = true
  AND (c.provider ILIKE '%VODAFONE%' OR c.code ILIKE '%VODAFONE%'
       OR c.name_ar LIKE '%فودافون%')
  AND (SELECT COUNT(*) FROM cash_containers w
       WHERE w.property_id = c.property_id AND w.kind = 'WALLET'
         AND w.is_active = true) = 1;

DO $$
DECLARE
  insta record;
  bank record;
  total numeric;
  bank_total numeric;
  je_id bigint;
  uid bigint;
  dept text;
BEGIN
  FOR insta IN
    SELECT * FROM cash_containers
    WHERE kind = 'INSTAPAY' AND is_active = true ORDER BY id ASC
  LOOP
    SELECT * INTO bank FROM cash_containers
    WHERE property_id = insta.property_id AND kind = 'BANK'
      AND UPPER(currency) = UPPER(insta.currency) AND is_active = true
    ORDER BY CASE WHEN code = 'CNT-CB-BANK' THEN 0 ELSE 1 END, id ASC
    LIMIT 1;
    IF NOT FOUND THEN
      CONTINUE; -- no safe target: leave the balance where it is
    END IF;
    SELECT COALESCE(SUM(balance), 0) INTO total
    FROM cash_box_containers
    WHERE property_id = insta.property_id AND container_id = insta.id;
    total := ROUND(total, 2);
    INSERT INTO cash_box_containers (property_id, cash_box_id, container_id, balance)
    SELECT property_id, cash_box_id, bank.id, ROUND(balance, 2)
    FROM cash_box_containers
    WHERE property_id = insta.property_id AND container_id = insta.id
    ON CONFLICT (property_id, cash_box_id, container_id)
    DO UPDATE SET balance = ROUND(cash_box_containers.balance + EXCLUDED.balance, 2);
    UPDATE cash_box_containers SET balance = 0
    WHERE property_id = insta.property_id AND container_id = insta.id;
    SELECT COALESCE(SUM(balance), 0) INTO bank_total
    FROM cash_box_containers
    WHERE property_id = insta.property_id AND container_id = bank.id;
    bank_total := ROUND(bank_total, 2);
    UPDATE cash_containers SET current_balance = bank_total WHERE id = bank.id;
    UPDATE cash_containers SET current_balance = 0, is_active = false WHERE id = insta.id;
    DELETE FROM payment_method_containers
    WHERE property_id = insta.property_id AND container_id = insta.id;
    IF total <> 0 THEN
      je_id := NULL;
      IF bank.account_id <> insta.account_id THEN
        SELECT id INTO uid FROM users
        WHERE property_id = insta.property_id ORDER BY id ASC LIMIT 1;
        INSERT INTO journal_entries (
          property_id, entry_number, entry_date, source_module,
          reference_number, description, status, total_debit,
          total_credit, created_by, approved_by
        ) VALUES (
          insta.property_id,
          'JE-MERGE-100-' || insta.property_id || '-' || insta.id,
          CURRENT_DATE, 'ACCOUNTING',
          'MERGE-INSTAPAY-100-' || insta.id,
          'دمج حاوية إنستاباي المنفصلة في الحساب البنكي اللي عليه الإنستا — migration 100',
          'POSTED', ABS(total), ABS(total), uid, uid
        ) RETURNING id INTO je_id;
        INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description)
        VALUES (je_id, CASE WHEN total > 0 THEN bank.account_id ELSE insta.account_id END,
                ABS(total), 0, 'نقل رصيد إنستاباي إلى الحساب البنكي');
        INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description)
        VALUES (je_id, CASE WHEN total > 0 THEN insta.account_id ELSE bank.account_id END,
                0, ABS(total), 'إقفال حاوية إنستاباي المنفصلة');
      END IF;
      INSERT INTO cash_container_transactions (
        property_id, container_id, cash_box_id, counter_container_id,
        tx_type, amount, signed_amount, balance_after, currency,
        description, journal_entry_id
      ) VALUES (
        insta.property_id, insta.id, bank.primary_box_id, bank.id,
        'TRANSFER_OUT', ABS(total), -total, 0, insta.currency,
        'دمج حاوية إنستاباي في الحساب البنكي — migration 100', je_id
      );
      INSERT INTO cash_container_transactions (
        property_id, container_id, cash_box_id, counter_container_id,
        tx_type, amount, signed_amount, balance_after, currency,
        description, journal_entry_id
      ) VALUES (
        insta.property_id, bank.id, bank.primary_box_id, insta.id,
        'TRANSFER_IN', ABS(total), total, bank_total, bank.currency,
        'استلام رصيد إنستاباي المدمج — migration 100', je_id
      );
    END IF;
    FOREACH dept IN ARRAY ARRAY['FRONT_DESK', 'FB', 'LAUNDRY', 'TOURS', 'GENERAL']
    LOOP
      INSERT INTO payment_method_containers (
        property_id, method_code, container_id, department, is_default
      ) VALUES (
        insta.property_id, 'BANK_INSTAPAY', bank.id, dept,
        UPPER(bank.currency) = 'EGP'
      )
      ON CONFLICT (property_id, method_code, container_id, department)
      DO UPDATE SET is_default = EXCLUDED.is_default;
    END LOOP;
  END LOOP;
END $$;

UPDATE cash_containers c
SET is_active = false
WHERE UPPER(c.currency) = 'EUR' AND ROUND(c.current_balance, 2) = 0
  AND NOT EXISTS (
    SELECT 1 FROM cash_box_containers cbc
    WHERE cbc.property_id = c.property_id AND cbc.container_id = c.id
      AND ROUND(cbc.balance, 2) <> 0
  );

DELETE FROM payment_method_containers pmc
USING cash_containers cc
WHERE cc.id = pmc.container_id AND cc.property_id = pmc.property_id
  AND UPPER(cc.currency) = 'EUR';

DELETE FROM payment_method_containers pmc
USING cash_containers cc
WHERE cc.id = pmc.container_id AND cc.property_id = pmc.property_id
  AND (
    (pmc.method_code = 'CASH' AND cc.kind <> 'CASH')
    OR (pmc.method_code = 'BANK_INSTAPAY' AND cc.kind <> 'BANK')
    OR (pmc.method_code = 'FAWRY' AND cc.kind <> 'FAWRY')
    OR (pmc.method_code = 'WALLET' AND cc.kind <> 'WALLET')
    OR (pmc.method_code = 'CARD' AND cc.kind <> 'OTHER')
  );

UPDATE payment_methods SET is_active = false WHERE code = 'CHEQUE';

UPDATE payment_methods SET sort_order = 1, is_default = true  WHERE code = 'CASH';
UPDATE payment_methods SET sort_order = 2, is_default = false WHERE code = 'FOLIO';
UPDATE payment_methods SET sort_order = 3, is_default = false WHERE code = 'BANK_INSTAPAY';
UPDATE payment_methods SET sort_order = 4, is_default = false WHERE code = 'FAWRY';
UPDATE payment_methods SET sort_order = 5, is_default = false WHERE code = 'WALLET';
UPDATE payment_methods SET sort_order = 6, is_default = false WHERE code = 'CARD';
UPDATE payment_methods SET sort_order = 7, is_default = false WHERE code = 'CORPORATE_AR';
