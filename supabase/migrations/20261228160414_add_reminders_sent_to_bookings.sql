-- Tracks which SMS reminders have been sent for each booking.
-- Example value: {"3day": true, "48hr": true, "24hr": true, "3hr": true}
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS reminders_sent jsonb DEFAULT '{}';

-- Enable pg_cron and pg_net for scheduled reminder invocations.
CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;
CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;

-- Hourly cron job: calls the send-reminders Edge Function via pg_net.
-- Uses the service_role key (injected by current_setting) so the function
-- can bypass RLS and query/update bookings.
SELECT cron.schedule(
  'send-sms-reminders',
  '0 * * * *',
  $$
  SELECT extensions.http_post(
    'https://roxbhzmdawiaxixeuhob.supabase.co/functions/v1/send-reminders',
    '{}',
    'application/json',
    ARRAY[
      extensions.http_header('Authorization', 'Bearer ' || current_setting('app.settings.service_role_key', true))
    ]
  );
  $$
);
