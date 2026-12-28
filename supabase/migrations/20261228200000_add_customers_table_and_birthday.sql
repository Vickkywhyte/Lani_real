-- Customers table — aggregated from bookings, stores birthday for CRM
CREATE TABLE customers (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  email text UNIQUE NOT NULL,
  name text,
  phone text,
  birthday_month integer,
  birthday_day integer,
  first_booking_at timestamptz,
  last_booking_at timestamptz,
  total_bookings integer DEFAULT 0,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;

-- Check if birthday exists for a given email (returns boolean only)
CREATE OR REPLACE FUNCTION check_birthday_exists(customer_email text)
RETURNS boolean AS $$
  SELECT EXISTS(
    SELECT 1 FROM customers
    WHERE email = customer_email
      AND birthday_month IS NOT NULL
      AND birthday_day IS NOT NULL
  );
$$ LANGUAGE sql SECURITY DEFINER;

-- Save birthday for a customer (upsert — only month and day, no year)
CREATE OR REPLACE FUNCTION save_customer_birthday(customer_email text, b_month integer, b_day integer)
RETURNS void AS $$
  INSERT INTO customers (email, birthday_month, birthday_day)
  VALUES (customer_email, b_month, b_day)
  ON CONFLICT (email)
  DO UPDATE SET birthday_month = b_month, birthday_day = b_day, updated_at = now();
$$ LANGUAGE sql SECURITY DEFINER;

-- Upsert customer on each booking (called from notify-booking Edge Function)
CREATE OR REPLACE FUNCTION upsert_customer_on_booking(p_email text, p_name text, p_phone text)
RETURNS void AS $$
  INSERT INTO customers (email, name, phone, first_booking_at, last_booking_at, total_bookings)
  VALUES (p_email, p_name, p_phone, now(), now(), 1)
  ON CONFLICT (email)
  DO UPDATE SET
    name = EXCLUDED.name,
    phone = EXCLUDED.phone,
    last_booking_at = now(),
    total_bookings = customers.total_bookings + 1,
    updated_at = now();
$$ LANGUAGE sql SECURITY DEFINER;

GRANT EXECUTE ON FUNCTION check_birthday_exists(text) TO anon;
GRANT EXECUTE ON FUNCTION save_customer_birthday(text, integer, integer) TO anon;

-- Backfill existing customers from bookings
INSERT INTO customers (email, name, phone, first_booking_at, last_booking_at, total_bookings)
SELECT
  customer_email,
  (array_agg(customer_name ORDER BY created_at DESC))[1],
  (array_agg(customer_phone ORDER BY created_at DESC))[1],
  MIN(created_at),
  MAX(created_at),
  COUNT(*)
FROM bookings
WHERE status = 'accepted' AND cancelled = false
GROUP BY customer_email
ON CONFLICT (email) DO NOTHING;
