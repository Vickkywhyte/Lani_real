// ─────────────────────────────────────────────────────────────────────────
// send-reminders — Supabase Edge Function
//
// Called hourly by pg_cron. Queries upcoming bookings (next 4 days) and
// sends branded SMS reminders via Twilio at four intervals: 3 days,
// 48 hours, 24 hours, and 3 hours before the appointment.
//
// ── SECRETS REQUIRED ──
//   TWILIO_ACCOUNT_SID   — Twilio Account SID
//   TWILIO_AUTH_TOKEN     — Twilio Auth Token
//   TWILIO_PHONE_NUMBER   — Twilio sender number (e.g. +17372508034)
//   SUPABASE_URL          — auto-injected
//   SUPABASE_SERVICE_ROLE_KEY — auto-injected
// ─────────────────────────────────────────────────────────────────────────

import { createClient } from 'npm:@supabase/supabase-js@2';

const TWILIO_ACCOUNT_SID = Deno.env.get('TWILIO_ACCOUNT_SID') ?? '';
const TWILIO_AUTH_TOKEN = Deno.env.get('TWILIO_AUTH_TOKEN') ?? '';
const TWILIO_PHONE_NUMBER = Deno.env.get('TWILIO_PHONE_NUMBER') ?? '';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

interface Booking {
  id: string;
  customer_name: string;
  customer_phone: string;
  service: string;
  date: string;
  time_slot: string;
  reminders_sent: Record<string, boolean>;
}

// Reminder thresholds: key stored in reminders_sent, hours before appointment
const REMINDER_TIERS = [
  { key: '3day', hoursBeforeMin: 71, hoursBeforeMax: Infinity },
  { key: '48hr', hoursBeforeMin: 47, hoursBeforeMax: 71 },
  { key: '24hr', hoursBeforeMin: 23, hoursBeforeMax: 47 },
  { key: '3hr',  hoursBeforeMin: 0,  hoursBeforeMax: 23 },
] as const;

function parseAppointmentTime(date: string, timeSlot: string): Date {
  // timeSlot is e.g. "9:00 AM", "12:00 PM", "3:00 PM"
  const match = timeSlot.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!match) throw new Error(`Cannot parse time_slot: ${timeSlot}`);

  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const ampm = match[3].toUpperCase();

  if (ampm === 'PM' && hours !== 12) hours += 12;
  if (ampm === 'AM' && hours === 12) hours = 0;

  // Appointments are in Eastern Time (Hamilton, Ontario)
  // Build an ISO string with the ET offset so the Date object is correct in UTC
  const etDate = new Date(`${date}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00-05:00`);
  return etDate;
}

function formatDate(dateStr: string): string {
  try {
    return new Date(`${dateStr}T12:00:00`).toLocaleDateString('en-US', {
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    });
  } catch {
    return dateStr;
  }
}

function getFirstName(fullName: string): string {
  return (fullName || '').trim().split(' ')[0] || 'there';
}

function normalizePhone(phone: string): string {
  // Strip everything except digits and leading +
  const digits = phone.replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) return digits;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return `+${digits}`;
}

function buildMessage(tier: string, booking: Booking): string {
  const firstName = getFirstName(booking.customer_name);
  const service = booking.service;
  const dateFormatted = formatDate(booking.date);
  const time = booking.time_slot;

  switch (tier) {
    case '3day':
      return (
        `Hi ${firstName}! This is a reminder from Lani Stylez that you have an appointment for ${service} on ${dateFormatted} at ${time}. ` +
        `If you need to reschedule or cancel, please contact us at least 48 hours before your appointment. ` +
        `Call/text: (416) 473-4578`
      );
    case '48hr':
      return (
        `Hi ${firstName}! Your ${service} appointment at Lani Stylez is in 2 days — ${dateFormatted} at ${time}. ` +
        `Need to cancel or reschedule? Please let us know within the next few hours to avoid losing your deposit. ` +
        `Call/text: (416) 473-4578`
      );
    case '24hr':
      return (
        `Hi ${firstName}! Your ${service} appointment at Lani Stylez is tomorrow, ${dateFormatted} at ${time}. ` +
        `We look forward to seeing you! If you have any questions, call/text: (416) 473-4578 — Lani Stylez`
      );
    case '3hr':
      return (
        `Hi ${firstName}! Just a reminder that your ${service} appointment at Lani Stylez is in 3 hours at ${time} today. ` +
        `We look forward to seeing you! — Lani Stylez`
      );
    default:
      return `Reminder: You have an appointment at Lani Stylez on ${dateFormatted} at ${time}.`;
  }
}

async function sendSms(to: string, body: string): Promise<boolean> {
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_PHONE_NUMBER) {
    console.error('Twilio credentials not set — skipping SMS.');
    return false;
  }

  const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`;
  const auth = btoa(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`);

  const params = new URLSearchParams();
  params.set('To', to);
  params.set('From', TWILIO_PHONE_NUMBER);
  params.set('Body', body);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });

    if (!res.ok) {
      const errBody = await res.text();
      console.error(`Twilio API error ${res.status} for ${to}: ${errBody}`);
      return false;
    }

    const result = await res.json();
    console.log(`SMS sent to ${to}: SID ${result.sid}`);
    return true;
  } catch (err) {
    console.error(`Failed to send SMS to ${to}:`, err);
    return false;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const sb = createClient(supabaseUrl, serviceRoleKey);

  try {
    const now = new Date();
    const todayStr = now.toISOString().split('T')[0];

    // Look 4 days ahead to catch 3-day reminders
    const futureDate = new Date(now);
    futureDate.setDate(futureDate.getDate() + 4);
    const futureStr = futureDate.toISOString().split('T')[0];

    const { data: bookings, error } = await sb
      .from('bookings')
      .select('id, customer_name, customer_phone, service, date, time_slot, reminders_sent')
      .eq('cancelled', false)
      .eq('status', 'accepted')
      .gte('date', todayStr)
      .lte('date', futureStr);

    if (error) {
      console.error('Failed to fetch bookings:', error);
      throw error;
    }

    console.log(`Found ${bookings?.length ?? 0} upcoming bookings to check.`);

    let sentCount = 0;

    for (const booking of (bookings ?? []) as Booking[]) {
      if (!booking.customer_phone) {
        console.log(`Booking ${booking.id}: no phone number, skipping.`);
        continue;
      }

      const sent = booking.reminders_sent ?? {};

      let appointmentTime: Date;
      try {
        appointmentTime = parseAppointmentTime(booking.date, booking.time_slot);
      } catch (err) {
        console.error(`Booking ${booking.id}: ${err}`);
        continue;
      }

      const hoursUntil = (appointmentTime.getTime() - now.getTime()) / (1000 * 60 * 60);

      // Skip past appointments
      if (hoursUntil < 0) continue;

      for (const tier of REMINDER_TIERS) {
        if (sent[tier.key]) continue;
        if (hoursUntil > tier.hoursBeforeMax) continue;
        if (hoursUntil < tier.hoursBeforeMin) continue;

        // This tier is due — send it
        const message = buildMessage(tier.key, booking);
        const phone = normalizePhone(booking.customer_phone);

        console.log(`Booking ${booking.id}: sending ${tier.key} reminder to ${phone} (${hoursUntil.toFixed(1)}h until appt)`);
        const success = await sendSms(phone, message);

        if (success) {
          const updatedSent = { ...sent, [tier.key]: true };

          const { error: updateError } = await sb
            .from('bookings')
            .update({ reminders_sent: updatedSent })
            .eq('id', booking.id);

          if (updateError) {
            console.error(`Booking ${booking.id}: failed to update reminders_sent:`, updateError);
          } else {
            sentCount++;
          }

          // Mark in local object so we don't double-send in this run
          sent[tier.key] = true;
        }

        // Only send one reminder per booking per run
        break;
      }
    }

    console.log(`Done. Sent ${sentCount} reminder(s).`);

    return new Response(JSON.stringify({ success: true, sent: sentCount }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    console.error('send-reminders error:', err);
    return new Response(JSON.stringify({ success: false, error: String(err) }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────
// Deploy:
//   supabase functions deploy send-reminders --project-ref roxbhzmdawiaxixeuhob
// ─────────────────────────────────────────────────────────────────────────
