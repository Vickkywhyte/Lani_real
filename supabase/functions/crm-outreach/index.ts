// ─────────────────────────────────────────────────────────────────────────
// crm-outreach — Supabase Edge Function
//
// Automated CRM outreach for Lani Stylez:
//   A) Post-appointment follow-up SMS (20–28 hours after appointment)
//   B) Rebooking nudge SMS (21–35 days since last visit, no upcoming booking)
//   C) Holiday greeting SMS (Christmas, New Year, Valentine's, Mother's Day,
//      Canadian Thanksgiving)
//
// Called hourly at minute 30 via pg_cron. Uses service_role key to bypass RLS.
//
// ── SECRETS (auto-injected + manually set) ──
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER
// ─────────────────────────────────────────────────────────────────────────

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const TWILIO_ACCOUNT_SID = Deno.env.get('TWILIO_ACCOUNT_SID') ?? '';
const TWILIO_AUTH_TOKEN = Deno.env.get('TWILIO_AUTH_TOKEN') ?? '';
const TWILIO_PHONE_NUMBER = Deno.env.get('TWILIO_PHONE_NUMBER') ?? '';

const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// ── Helpers ──────────────────────────────────────────────────────────────

function getFirstName(name: string): string {
  return (name || '').trim().split(' ')[0] || 'there';
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

// Time-slot string → hours offset from midnight
function slotToHour(slot: string): number {
  if (slot.startsWith('9:'))  return 9;
  if (slot.startsWith('12:')) return 12;
  if (slot.startsWith('3:'))  return 15;
  return 12; // fallback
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
      console.error(`Twilio error ${res.status} for ${to}: ${errBody}`);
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

async function logCrm(
  email: string, phone: string | null, type: string,
  subtype: string | null, bookingId: string | null, channel: string,
): Promise<boolean> {
  const { error } = await sb.from('crm_log').insert({
    customer_email: email,
    customer_phone: phone,
    message_type: type,
    message_subtype: subtype,
    booking_id: bookingId,
    channel,
  });
  if (error) {
    // 23505 = unique violation → already sent
    if (error.code === '23505') {
      console.log(`CRM log duplicate skipped: ${type}/${subtype} for ${email}`);
      return false;
    }
    console.error('CRM log insert error:', error);
    return false;
  }
  return true;
}

// ── A) Post-Appointment Follow-Up ───────────────────────────────────────

async function handlePostAppointment(): Promise<number> {
  const now = new Date();
  let sent = 0;

  // Find accepted, non-cancelled bookings from 20–28 hours ago
  const { data: bookings, error } = await sb
    .from('bookings')
    .select('id, customer_name, customer_email, customer_phone, service, date, time_slot')
    .eq('status', 'accepted')
    .eq('cancelled', false);

  if (error) { console.error('Post-appointment query error:', error); return 0; }
  if (!bookings || bookings.length === 0) return 0;

  for (const b of bookings) {
    // Calculate appointment end time (appointment date + slot hour + ~3 hours for service)
    const apptHour = slotToHour(b.time_slot);
    const apptTime = new Date(`${b.date}T00:00:00`);
    apptTime.setHours(apptHour);

    const hoursSince = (now.getTime() - apptTime.getTime()) / (1000 * 60 * 60);
    if (hoursSince < 20 || hoursSince > 28) continue;

    // Check if already sent for this booking
    const { data: existing } = await sb
      .from('crm_log')
      .select('id')
      .eq('booking_id', b.id)
      .eq('message_type', 'post_appointment')
      .limit(1);

    if (existing && existing.length > 0) continue;

    const firstName = getFirstName(b.customer_name);
    const service = b.service.length > 60 ? b.service.substring(0, 58) + '…' : b.service;
    const msg = `Hi ${firstName}! Thank you for visiting Lani Stylez today. We hope you love your ${service}! If you have any questions about maintenance or styling, don't hesitate to reach out. We'd love to see you again soon! Book your next appointment at lanistylez.com \u2014 Lani Stylez (416) 473-4578`;

    if (!b.customer_phone) { console.log(`No phone for ${b.customer_email} — skipping post-appt`); continue; }

    const logged = await logCrm(b.customer_email, b.customer_phone, 'post_appointment', null, b.id, 'sms');
    if (!logged) continue;

    const ok = await sendSms(b.customer_phone, msg);
    if (ok) sent++;
    await sleep(500);
  }

  return sent;
}

// ── B) Rebooking Nudge ──────────────────────────────────────────────────

async function handleRebookingNudge(): Promise<number> {
  const now = new Date();
  const todayStr = now.toISOString().split('T')[0];
  let sent = 0;

  // Find the most recent accepted, non-cancelled booking per customer email
  // where the appointment was 21–35 days ago
  const thirtyFiveDaysAgo = new Date(now);
  thirtyFiveDaysAgo.setDate(thirtyFiveDaysAgo.getDate() - 35);
  const twentyOneDaysAgo = new Date(now);
  twentyOneDaysAgo.setDate(twentyOneDaysAgo.getDate() - 21);

  const { data: candidates, error } = await sb
    .from('bookings')
    .select('id, customer_name, customer_email, customer_phone, date')
    .eq('status', 'accepted')
    .eq('cancelled', false)
    .gte('date', thirtyFiveDaysAgo.toISOString().split('T')[0])
    .lte('date', twentyOneDaysAgo.toISOString().split('T')[0])
    .order('date', { ascending: false });

  if (error) { console.error('Rebooking query error:', error); return 0; }
  if (!candidates || candidates.length === 0) return 0;

  // Group by customer email, keep the most recent
  const byEmail = new Map<string, typeof candidates[0]>();
  for (const b of candidates) {
    if (!byEmail.has(b.customer_email)) {
      byEmail.set(b.customer_email, b);
    }
  }

  for (const [email, b] of byEmail) {
    // Check if they have any upcoming bookings
    const { data: upcoming } = await sb
      .from('bookings')
      .select('id')
      .eq('customer_email', email)
      .gte('date', todayStr)
      .neq('status', 'declined')
      .eq('cancelled', false)
      .limit(1);

    if (upcoming && upcoming.length > 0) continue;

    // Check if we already sent a rebooking nudge in the last 30 days
    const thirtyDaysAgoISO = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { data: recent } = await sb
      .from('crm_log')
      .select('id')
      .eq('customer_email', email)
      .eq('message_type', 'rebooking_nudge')
      .gte('sent_at', thirtyDaysAgoISO)
      .limit(1);

    if (recent && recent.length > 0) continue;

    if (!b.customer_phone) { console.log(`No phone for ${email} — skipping rebooking nudge`); continue; }

    const firstName = getFirstName(b.customer_name);
    const msg = `Hi ${firstName}! It's been a while since your last visit to Lani Stylez. We'd love to see you again! Book your next appointment at lanistylez.com or call/text us at (416) 473-4578. \u2014 Lani Stylez`;

    // Use booking_id = null, subtype = date string to allow one per 30-day window
    const subtype = `nudge_${todayStr}`;
    const logged = await logCrm(email, b.customer_phone, 'rebooking_nudge', subtype, null, 'sms');
    if (!logged) continue;

    const ok = await sendSms(b.customer_phone, msg);
    if (ok) sent++;
    await sleep(500);
  }

  return sent;
}

// ── C) Holiday Greetings ────────────────────────────────────────────────

interface Holiday {
  name: string;
  subtype: (year: number) => string;
  matches: (d: Date) => boolean;
  message: (firstName: string) => string;
}

function nthDayOfMonth(year: number, month: number, dayOfWeek: number, nth: number): Date {
  const first = new Date(year, month, 1);
  let offset = (dayOfWeek - first.getDay() + 7) % 7;
  offset += (nth - 1) * 7;
  return new Date(year, month, 1 + offset);
}

const HOLIDAYS: Holiday[] = [
  {
    name: 'Christmas',
    subtype: (y) => `christmas_${y}`,
    matches: (d) => d.getMonth() === 11 && d.getDate() === 25,
    message: (fn) => `Merry Christmas, ${fn}! Wishing you a beautiful holiday season filled with joy and love. Thank you for being part of the Lani Stylez family. We look forward to seeing you in the new year! \u2014 Lani Stylez`,
  },
  {
    name: "New Year's Day",
    subtype: (y) => `new_year_${y}`,
    matches: (d) => d.getMonth() === 0 && d.getDate() === 1,
    message: (fn) => `Happy New Year, ${fn}! Wishing you an amazing year ahead. Start the year looking your best \u2014 book your first appointment of the year at lanistylez.com! \u2014 Lani Stylez`,
  },
  {
    name: "Valentine's Day",
    subtype: (y) => `valentines_${y}`,
    matches: (d) => d.getMonth() === 1 && d.getDate() === 14,
    message: (fn) => `Happy Valentine's Day, ${fn}! Treat yourself to a fresh look this season. Book at lanistylez.com \u2014 Lani Stylez`,
  },
  {
    name: "Mother's Day",
    subtype: (y) => `mothers_day_${y}`,
    matches: (d) => {
      // Second Sunday of May
      const md = nthDayOfMonth(d.getFullYear(), 4, 0, 2); // month 4 = May, day 0 = Sunday
      return d.getMonth() === 4 && d.getDate() === md.getDate();
    },
    message: (fn) => `Happy Mother's Day, ${fn}! You deserve to be pampered. Book a session at lanistylez.com and let us take care of you. \u2014 Lani Stylez`,
  },
  {
    name: 'Canadian Thanksgiving',
    subtype: (y) => `thanksgiving_${y}`,
    matches: (d) => {
      // Second Monday of October
      const td = nthDayOfMonth(d.getFullYear(), 9, 1, 2); // month 9 = October, day 1 = Monday
      return d.getMonth() === 9 && d.getDate() === td.getDate();
    },
    message: (fn) => `Happy Thanksgiving, ${fn}! We're grateful to have you as part of the Lani Stylez family. Enjoy the long weekend! \u2014 Lani Stylez`,
  },
];

async function handleHolidayGreetings(): Promise<number> {
  const now = new Date();
  const year = now.getFullYear();
  let sent = 0;

  // Find which holidays match today
  const todayHolidays = HOLIDAYS.filter(h => h.matches(now));
  if (todayHolidays.length === 0) return 0;

  // Get all unique customers with at least one accepted, non-cancelled booking
  const { data: allBookings, error } = await sb
    .from('bookings')
    .select('customer_name, customer_email, customer_phone, date')
    .eq('status', 'accepted')
    .eq('cancelled', false)
    .order('date', { ascending: false });

  if (error) { console.error('Holiday query error:', error); return 0; }
  if (!allBookings || allBookings.length === 0) return 0;

  // Deduplicate by email, keeping the most recent booking's name/phone
  const customers = new Map<string, { name: string; phone: string }>();
  for (const b of allBookings) {
    if (!customers.has(b.customer_email) && b.customer_phone) {
      customers.set(b.customer_email, { name: b.customer_name, phone: b.customer_phone });
    }
  }

  for (const holiday of todayHolidays) {
    const subtype = holiday.subtype(year);
    console.log(`Processing holiday: ${holiday.name} (${subtype}) — ${customers.size} customers`);

    for (const [email, cust] of customers) {
      const firstName = getFirstName(cust.name);
      const msg = holiday.message(firstName);

      const logged = await logCrm(email, cust.phone, 'holiday_greeting', subtype, null, 'sms');
      if (!logged) continue; // already sent or error

      const ok = await sendSms(cust.phone, msg);
      if (ok) sent++;
      await sleep(500); // Rate-limit protection
    }
  }

  return sent;
}

// ── D) Birthday Greetings ───────────────────────────────────────────────

async function handleBirthdayGreetings(): Promise<number> {
  const now = new Date();
  const month = now.getMonth() + 1; // 1-12
  const day = now.getDate();
  const year = now.getFullYear();
  const subtype = `birthday_${year}`;
  let sent = 0;

  const { data: customers, error } = await sb
    .from('customers')
    .select('email, name, phone, birthday_month, birthday_day')
    .eq('birthday_month', month)
    .eq('birthday_day', day)
    .not('phone', 'is', null);

  if (error) { console.error('Birthday query error:', error); return 0; }
  if (!customers || customers.length === 0) return 0;

  console.log(`Birthday greetings: ${customers.length} customers have birthdays today`);

  for (const c of customers) {
    if (!c.phone) continue;

    const firstName = getFirstName(c.name || '');
    const msg = `Happy Birthday, ${firstName}! 🎂 Wishing you a wonderful day from all of us at Lani Stylez. As a birthday treat, enjoy 15% off your next appointment \u2014 just mention this text when you book! Visit lanistylez.com or call/text (416) 473-4578. \u2014 Lani Stylez`;

    const logged = await logCrm(c.email, c.phone, 'birthday_greeting', subtype, null, 'sms');
    if (!logged) continue;

    const ok = await sendSms(c.phone, msg);
    if (ok) sent++;
    await sleep(500);
  }

  return sent;
}

// ── Main handler ────────────────────────────────────────────────────────

Deno.serve(async (_req: Request) => {
  console.log('crm-outreach invoked at', new Date().toISOString());

  const results = {
    post_appointment: 0,
    rebooking_nudge: 0,
    holiday_greeting: 0,
    birthday_greeting: 0,
  };

  try {
    results.post_appointment = await handlePostAppointment();
    console.log(`Post-appointment follow-ups sent: ${results.post_appointment}`);
  } catch (err) {
    console.error('Post-appointment handler error:', err);
  }

  try {
    results.rebooking_nudge = await handleRebookingNudge();
    console.log(`Rebooking nudges sent: ${results.rebooking_nudge}`);
  } catch (err) {
    console.error('Rebooking nudge handler error:', err);
  }

  try {
    results.holiday_greeting = await handleHolidayGreetings();
    console.log(`Holiday greetings sent: ${results.holiday_greeting}`);
  } catch (err) {
    console.error('Holiday greeting handler error:', err);
  }

  try {
    results.birthday_greeting = await handleBirthdayGreetings();
    console.log(`Birthday greetings sent: ${results.birthday_greeting}`);
  } catch (err) {
    console.error('Birthday greeting handler error:', err);
  }

  const total = results.post_appointment + results.rebooking_nudge + results.holiday_greeting + results.birthday_greeting;
  console.log(`CRM outreach complete — ${total} messages sent.`);

  return new Response(JSON.stringify({ success: true, ...results }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
});
