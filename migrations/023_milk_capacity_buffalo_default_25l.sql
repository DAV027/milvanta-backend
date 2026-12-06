-- Migration 023: Set authoritative default daily capacities (Cow: 100L, Buffalo: 25L)
-- Safe and idempotent: preserves historical capacities, date-specific overrides, orders, subscriptions, and payment records.

INSERT INTO milk_capacity_defaults (milk_type, daily_litres)
VALUES
  ('cow', 100.00),
  ('buffalo', 25.00)
ON CONFLICT (milk_type) DO NOTHING;

-- Update legacy uncustomized 80.00L Buffalo default seed to 25.00L
UPDATE milk_capacity_defaults
SET daily_litres = 25.00,
    updated_at = NOW()
WHERE milk_type = 'buffalo'
  AND daily_litres = 80.00;
