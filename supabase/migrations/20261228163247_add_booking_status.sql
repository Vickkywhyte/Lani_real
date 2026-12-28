-- Booking approval workflow: Lani reviews each request before the
-- customer gets a confirmation email with the deposit payment link.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'pending';

-- Existing bookings were implicitly accepted — keep them working.
UPDATE bookings SET status = 'accepted' WHERE status = 'pending';
