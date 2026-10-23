-- Drops a database trigger discovered while investigating the booking-form
-- RLS outage (migration 20261023084844). It was never tracked in this repo
-- and predates any migration here:
--
--   CREATE TRIGGER on_new_booking AFTER INSERT ON public.bookings
--     FOR EACH ROW EXECUTE FUNCTION public.notify_new_booking();
--
-- notify_new_booking() calls net.http_post() to the notify-booking Edge
-- Function on every insert — a second, server-side notification path
-- running in parallel with the client-side fetch() already in
-- index.html's handleBooking(), which this repo does control and which
-- sends the same (now also booking_id-bearing) payload. Keeping both
-- means every real booking likely sends duplicate customer/owner emails.
-- This keeps the client-side fetch as the single notification path.
DROP TRIGGER IF EXISTS on_new_booking ON public.bookings;
DROP FUNCTION IF EXISTS public.notify_new_booking();
