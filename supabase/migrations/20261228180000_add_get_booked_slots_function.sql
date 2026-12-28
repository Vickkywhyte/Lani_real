-- Returns booked time slots for a given date.
-- SECURITY DEFINER bypasses RLS so anon can call it without SELECT on bookings.
-- Only returns time slot strings — no customer data exposed.
CREATE OR REPLACE FUNCTION get_booked_slots(check_date date)
RETURNS text[] AS $$
  SELECT COALESCE(array_agg(time_slot), '{}')
  FROM bookings
  WHERE date = check_date
    AND cancelled = false
    AND status != 'declined';
$$ LANGUAGE sql SECURITY DEFINER;

GRANT EXECUTE ON FUNCTION get_booked_slots(date) TO anon;

-- Returns dates that are fully booked within a given range.
-- Used on page load to grey out dates in the calendar.
CREATE OR REPLACE FUNCTION get_fully_booked_dates(start_date date, end_date date)
RETURNS date[] AS $$
  SELECT COALESCE(array_agg(d.date), '{}')
  FROM (
    SELECT date
    FROM bookings
    WHERE date BETWEEN start_date AND end_date
      AND cancelled = false
      AND status != 'declined'
    GROUP BY date
    HAVING count(DISTINCT time_slot) >= 3
  ) d;
$$ LANGUAGE sql SECURITY DEFINER;

GRANT EXECUTE ON FUNCTION get_fully_booked_dates(date, date) TO anon;
