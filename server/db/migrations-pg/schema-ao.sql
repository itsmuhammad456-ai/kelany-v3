-- Migration 092: buffet & laundry payments in the hotel's enabled
-- currencies. Direct collections (walk-in/staff pay-now buffet
-- order, direct laundry order, staff-account and credit-card
-- collections) freeze their FX terms on their own row, exactly like
-- `payments` does for order/card payments: pay_currency +
-- pay_original_amount (collected, in that currency) +
-- pay_exchange_rate with source/time/stale/manual flags. The
-- amount/total_amount columns stay base-currency accounting
-- amounts. NULL pay_currency = pre-092 row (base currency).
-- Boolean columns are real booleans; the service binds JS booleans
-- (never 0/1). Twin of 092_buffet_laundry_fx.ts.

ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS pay_currency text;
ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS pay_original_amount numeric(19,4);
ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS pay_exchange_rate numeric(19,8);
ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS pay_exchange_rate_source text NOT NULL DEFAULT '';
ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS pay_exchange_rate_at timestamptz;
ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS pay_exchange_rate_stale boolean NOT NULL DEFAULT false;
ALTER TABLE pos_orders ADD COLUMN IF NOT EXISTS pay_manual_rate_override boolean NOT NULL DEFAULT false;

ALTER TABLE laundry_orders ADD COLUMN IF NOT EXISTS pay_currency text;
ALTER TABLE laundry_orders ADD COLUMN IF NOT EXISTS pay_original_amount numeric(19,4);
ALTER TABLE laundry_orders ADD COLUMN IF NOT EXISTS pay_exchange_rate numeric(19,8);
ALTER TABLE laundry_orders ADD COLUMN IF NOT EXISTS pay_exchange_rate_source text NOT NULL DEFAULT '';
ALTER TABLE laundry_orders ADD COLUMN IF NOT EXISTS pay_exchange_rate_at timestamptz;
ALTER TABLE laundry_orders ADD COLUMN IF NOT EXISTS pay_exchange_rate_stale boolean NOT NULL DEFAULT false;
ALTER TABLE laundry_orders ADD COLUMN IF NOT EXISTS pay_manual_rate_override boolean NOT NULL DEFAULT false;

ALTER TABLE fb_credit_payments ADD COLUMN IF NOT EXISTS pay_currency text;
ALTER TABLE fb_credit_payments ADD COLUMN IF NOT EXISTS pay_original_amount numeric(19,4);
ALTER TABLE fb_credit_payments ADD COLUMN IF NOT EXISTS pay_exchange_rate numeric(19,8);
ALTER TABLE fb_credit_payments ADD COLUMN IF NOT EXISTS pay_exchange_rate_source text NOT NULL DEFAULT '';
ALTER TABLE fb_credit_payments ADD COLUMN IF NOT EXISTS pay_exchange_rate_at timestamptz;
ALTER TABLE fb_credit_payments ADD COLUMN IF NOT EXISTS pay_exchange_rate_stale boolean NOT NULL DEFAULT false;
ALTER TABLE fb_credit_payments ADD COLUMN IF NOT EXISTS pay_manual_rate_override boolean NOT NULL DEFAULT false;

ALTER TABLE staff_buffet_payments ADD COLUMN IF NOT EXISTS pay_currency text;
ALTER TABLE staff_buffet_payments ADD COLUMN IF NOT EXISTS pay_original_amount numeric(19,4);
ALTER TABLE staff_buffet_payments ADD COLUMN IF NOT EXISTS pay_exchange_rate numeric(19,8);
ALTER TABLE staff_buffet_payments ADD COLUMN IF NOT EXISTS pay_exchange_rate_source text NOT NULL DEFAULT '';
ALTER TABLE staff_buffet_payments ADD COLUMN IF NOT EXISTS pay_exchange_rate_at timestamptz;
ALTER TABLE staff_buffet_payments ADD COLUMN IF NOT EXISTS pay_exchange_rate_stale boolean NOT NULL DEFAULT false;
ALTER TABLE staff_buffet_payments ADD COLUMN IF NOT EXISTS pay_manual_rate_override boolean NOT NULL DEFAULT false;

-- The Sof pay window offers CARD for staff collections and the
-- route accepts it; the 012 CHECK refused it at insert time.
DO $$
DECLARE
  cname text;
BEGIN
  SELECT conname INTO cname
  FROM pg_constraint
  WHERE conrelid = 'staff_buffet_payments'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%payment_method%';
  IF cname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE staff_buffet_payments DROP CONSTRAINT %I', cname);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'staff_buffet_payments'::regclass
      AND conname = 'staff_buffet_payments_payment_method_check'
  ) THEN
    ALTER TABLE staff_buffet_payments
      ADD CONSTRAINT staff_buffet_payments_payment_method_check
      CHECK (payment_method IN ('CASH','CARD','PAYROLL','WALLET'));
  END IF;
END $$;
