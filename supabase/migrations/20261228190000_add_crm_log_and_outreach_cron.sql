-- CRM outreach log — tracks all automated messages to prevent duplicates
CREATE TABLE crm_log (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  customer_email text NOT NULL,
  customer_phone text,
  message_type text NOT NULL,
  message_subtype text,
  booking_id uuid REFERENCES bookings(id),
  channel text NOT NULL,
  sent_at timestamptz DEFAULT now(),
  UNIQUE(customer_email, message_type, message_subtype)
);

ALTER TABLE crm_log ENABLE ROW LEVEL SECURITY;
-- No anon policies — admin-only table accessed via service_role key

-- Hourly cron job at minute 30 (offset from reminders at minute 0)
SELECT cron.schedule(
  'crm-outreach-check',
  '30 * * * *',
  $$
  SELECT extensions.http_post(
    'https://roxbhzmdawiaxixeuhob.supabase.co/functions/v1/crm-outreach',
    '{}',
    'application/json',
    ARRAY[
      extensions.http_header('Authorization', 'Bearer ' || current_setting('app.settings.service_role_key', true))
    ]
  );
  $$
);
