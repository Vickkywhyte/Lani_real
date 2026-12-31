// ─────────────────────────────────────────────────────────────────────────
// booking-action — Supabase Edge Function
//
// Handles the Accept / Decline links Lani clicks from her email.
// GET ?id={booking_id}&action=accept|decline&token={hmac}
//
// On accept: sets status = 'accepted', emails the customer the full
//   confirmation with the Stripe deposit link.
// On decline: sets status = 'declined', emails the customer a polite
//   decline notice.
//
// ── SECRETS REQUIRED ──
//   BOOKING_ACTION_SECRET  — HMAC key for verifying the token
//   RESEND_API_KEY         — already set
//   SUPABASE_URL           — auto-injected
//   SUPABASE_SERVICE_ROLE_KEY — auto-injected
// ─────────────────────────────────────────────────────────────────────────

import { createClient } from 'npm:@supabase/supabase-js@2';

const BOOKING_ACTION_SECRET = Deno.env.get('BOOKING_ACTION_SECRET') ?? '';
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') ?? '';

const GOLD = '#B8924A';
const GOLD_D = '#8a6a30';
const DARK = '#0f0f0f';
const LIGHT = '#F7F3EE';

const STRIPE_DEPOSIT_BASE_URL = 'https://buy.stripe.com/28E4gBbkR9u66FcfSw6kg00';

interface BookingRow {
  id: string;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  service: string;
  date: string;
  time_slot: string;
  status: string;
}

// ── Helpers ──────────────────────────────────────────────────────────────

async function hmacSha256(key: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function escapeHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function formatDate(dateStr: string): string {
  try {
    return new Date(`${dateStr}T12:00:00`).toLocaleDateString('en-US', {
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    });
  } catch { return dateStr; }
}

function getFirstName(name: string): string {
  return (name || '').trim().split(' ')[0] || 'there';
}

// ── Calendar (.ics) helpers ─────────────────────────────────────────────

function slotToHour(slot: string): number {
  if (slot.startsWith('9:'))  return 9;
  if (slot.startsWith('12:')) return 12;
  if (slot.startsWith('3:'))  return 15;
  return 12;
}

function pad(n: number): string {
  return n.toString().padStart(2, '0');
}

// RFC 5545 escaping: backslash, semicolon, comma, and newlines
function icsEscape(str: string): string {
  return str
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r/g, '')
    .replace(/\n/g, '\\n');
}

function utf8ToBase64(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function buildIcs(booking: BookingRow): string {
  const hour = slotToHour(booking.time_slot);
  const [y, m, d] = booking.date.split('-').map(Number);
  const startStr = `${y}${pad(m)}${pad(d)}T${pad(hour)}0000`;
  const endStr   = `${y}${pad(m)}${pad(d)}T${pad(hour + 3)}0000`;

  const now = new Date();
  const dtstamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth()+1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;

  const summary = icsEscape(`Lani Stylez - ${booking.customer_name} - ${booking.service}`);
  const location = icsEscape('Lani Stylez — 550 Upper James Street, Hamilton, ON');
  const description = icsEscape(
    `Client: ${booking.customer_name}\n` +
    `Phone: ${booking.customer_phone}\n` +
    `Email: ${booking.customer_email}\n` +
    `Service: ${booking.service}`
  );
  const uid = `${booking.id}@lanistylez.com`;

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Lani Stylez//Booking//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VTIMEZONE',
    'TZID:America/Toronto',
    'BEGIN:STANDARD',
    'DTSTART:19701101T020000',
    'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU',
    'TZOFFSETFROM:-0400',
    'TZOFFSETTO:-0500',
    'TZNAME:EST',
    'END:STANDARD',
    'BEGIN:DAYLIGHT',
    'DTSTART:19700308T020000',
    'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU',
    'TZOFFSETFROM:-0500',
    'TZOFFSETTO:-0400',
    'TZNAME:EDT',
    'END:DAYLIGHT',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${dtstamp}`,
    `DTSTART;TZID=America/Toronto:${startStr}`,
    `DTEND;TZID=America/Toronto:${endStr}`,
    `SUMMARY:${summary}`,
    `DESCRIPTION:${description}`,
    `LOCATION:${location}`,
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'END:VCALENDAR',
  ];

  return lines.join('\r\n');
}

function icsFileName(booking: BookingRow): string {
  const name = booking.customer_name.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
  return `lanistylez-${name || 'booking'}-${booking.date}.ics`;
}

function buildStripeDepositUrl(booking: BookingRow): string {
  const params = new URLSearchParams();
  if (booking.customer_email) params.set('prefilled_email', booking.customer_email);
  params.set('client_reference_id', booking.id);
  const q = params.toString();
  return q ? `${STRIPE_DEPOSIT_BASE_URL}?${q}` : STRIPE_DEPOSIT_BASE_URL;
}

function brandedPage(title: string, body: string): string {
  return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${title} — Lani Stylez</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:${DARK};color:${LIGHT};display:flex;align-items:center;justify-content:center;min-height:100vh;padding:2rem}
  .card{background:#1a1a1a;border:1px solid rgba(184,146,74,.25);border-radius:8px;padding:2.5rem;max-width:480px;width:100%;text-align:center}
  .logo{font-family:Georgia,'Times New Roman',serif;font-size:1.4rem;letter-spacing:.08em;color:#fff;margin-bottom:.4rem}
  .logo span{color:${GOLD}}
  h1{font-family:Georgia,'Times New Roman',serif;font-size:1.5rem;color:${GOLD};margin:1.5rem 0 1rem}
  p{font-size:.95rem;line-height:1.7;color:rgba(247,243,238,.75);margin-bottom:.6rem}
  .detail{color:${GOLD};font-weight:600}
</style></head><body><div class="card">
  <div class="logo">Lani <span>Stylez</span></div>
  <div style="font-size:.7rem;letter-spacing:.12em;text-transform:uppercase;color:rgba(255,255,255,.4)">Hamilton's Premier Hair Styling</div>
  ${body}
</div></body></html>`;
}

// ── Full confirmation email (sent on accept — same as the original) ─────

function buildConfirmationEmailHtml(booking: BookingRow): string {
  const firstName = escapeHtml(getFirstName(booking.customer_name));
  const stripeUrl = buildStripeDepositUrl(booking);
  const service = escapeHtml(booking.service || '');
  const dateFormatted = formatDate(booking.date);
  const time = escapeHtml(booking.time_slot || '');

  return `<!DOCTYPE html><html><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1.0"/><title>Booking Confirmed — Lani Stylez</title></head>
<body style="margin:0;padding:0;background:${LIGHT};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${LIGHT};padding:32px 16px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 2px 18px rgba(0,0,0,.06);">

<!-- Header -->
<tr><td style="background:${DARK};padding:32px 32px 28px;text-align:center;">
  <div style="font-family:Georgia,'Times New Roman',serif;font-size:22px;letter-spacing:.08em;color:#ffffff;margin-bottom:4px;">Lani <span style="color:${GOLD};">Stylez</span></div>
  <div style="color:rgba(255,255,255,.55);font-size:11px;letter-spacing:.15em;text-transform:uppercase;">Hamilton's Premier Hair Styling Experience</div>
</td></tr>

<!-- Greeting -->
<tr><td style="padding:32px 32px 8px;">
  <h1 style="font-family:Georgia,'Times New Roman',serif;font-size:24px;color:${DARK};margin:0 0 12px;">Your Booking is Confirmed, ${firstName}!</h1>
  <p style="font-size:15px;line-height:1.6;color:#2C2C2C;margin:0 0 24px;">Great news — Lani has accepted your appointment. Here are your details:</p>
</td></tr>

<!-- Details -->
<tr><td style="padding:0 32px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${LIGHT};border-radius:8px;padding:4px 0;">
    <tr><td style="padding:14px 20px;border-bottom:1px solid rgba(0,0,0,.06);"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Service(s)</span><br/><span style="font-size:15px;color:${DARK};font-weight:600;">${service}</span></td></tr>
    <tr><td style="padding:14px 20px;border-bottom:1px solid rgba(0,0,0,.06);"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Date</span><br/><span style="font-size:15px;color:${DARK};font-weight:600;">${dateFormatted}</span></td></tr>
    <tr><td style="padding:14px 20px;"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Time</span><br/><span style="font-size:15px;color:${DARK};font-weight:600;">${time}</span></td></tr>
  </table>
</td></tr>

<!-- Deposit -->
<tr><td style="padding:28px 32px 0;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-left:3px solid ${GOLD};background:rgba(184,146,74,0.06);border-radius:8px;">
    <tr><td style="padding:20px 24px;">
      <h2 style="font-family:Georgia,'Times New Roman',serif;font-size:18px;color:${GOLD};margin:0 0 10px;">Secure Your Appointment</h2>
      <p style="font-size:14px;line-height:1.6;color:#2C2C2C;margin:0 0 6px;">A $40 deposit is required to confirm your booking.</p>
      <p style="font-size:13px;line-height:1.5;color:${GOLD};margin:0 0 16px;">Remaining balance is due on the day of service (+ 13% HST).</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:6px;margin-bottom:10px;">
        <tr><td style="padding:14px 16px;">
          <p style="margin:0 0 6px;font-size:14px;color:${DARK};">💳 <strong>Pay Online (Stripe)</strong></p>
          <a href="${stripeUrl}" target="_blank" style="display:inline-block;background:${GOLD};color:#ffffff;text-decoration:none;padding:10px 22px;border-radius:5px;font-family:Georgia,'Times New Roman',serif;font-size:14px;margin-top:4px;">Pay $40 Deposit</a>
        </td></tr>
      </table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:6px;margin-bottom:14px;">
        <tr><td style="padding:14px 16px;">
          <p style="margin:0 0 4px;font-size:14px;color:${DARK};">🏦 <strong>Interac e-Transfer</strong></p>
          <p style="margin:0;font-size:13.5px;color:#555;">Send $40 to <strong>lanistylez2@gmail.com</strong></p>
        </td></tr>
      </table>
      <p style="font-size:13px;color:${GOLD_D};font-style:italic;margin:0;">Your appointment is not confirmed until the deposit is received.</p>
    </td></tr>
  </table>
</td></tr>

<!-- Visit Us -->
<tr><td style="padding:24px 32px 0;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${DARK};border-radius:8px;">
    <tr><td style="padding:24px 28px;">
      <h2 style="font-family:Georgia,'Times New Roman',serif;font-size:17px;color:${GOLD};margin:0 0 14px;">Visit Us</h2>
      <p style="font-size:14px;line-height:1.7;color:${LIGHT};margin:0 0 6px;">📍 550 Upper James Street, Hamilton, ON</p>
      <p style="font-size:14px;line-height:1.7;color:${LIGHT};margin:0 0 6px;">🅿️ Free parking available on-site</p>
      <p style="font-size:14px;line-height:1.7;color:${LIGHT};margin:0 0 6px;">📞 <strong style="color:${GOLD};">+1 416 473-4578</strong></p>
      <p style="font-size:14px;line-height:1.7;color:${LIGHT};margin:0;">📧 <strong style="color:${GOLD};">lanistylez2@gmail.com</strong></p>
    </td></tr>
  </table>
</td></tr>

<!-- Policy -->
<tr><td style="padding:24px 32px 8px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${LIGHT};border-radius:8px;border-left:3px solid ${GOLD};">
    <tr><td style="padding:18px 20px;">
      <p style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:${GOLD};margin:0 0 10px;font-weight:600;">Booking Policy</p>
      <p style="font-size:13px;line-height:1.8;color:#555;margin:0;">
        ✦ $40 non-refundable deposit — balance + 13% HST due day of service<br/>
        ✦ Cancel 48+ hrs ahead: one-time deposit transfer within 30 days<br/>
        ✦ Late cancel (under 48 hrs): deposit forfeited<br/>
        ✦ One reschedule with 48+ hrs notice; late changes need a new deposit<br/>
        ✦ Salon cancellation: full refund or transfer — your choice
      </p>
    </td></tr>
  </table>
</td></tr>

<!-- Footer -->
<tr><td style="background:${DARK};padding:24px 32px;text-align:center;margin-top:24px;">
  <div style="font-family:Georgia,'Times New Roman',serif;font-size:16px;color:#ffffff;margin-bottom:6px;">Lani <span style="color:${GOLD};">Stylez</span></div>
  <div style="font-size:12.5px;color:rgba(255,255,255,.5);line-height:1.7;">550 Upper James Street, Hamilton, ON<br/>+1 416 473-4578</div>
</td></tr>

</table></td></tr></table></body></html>`;
}

// ── Owner acceptance confirmation email (with .ics attachment) ─────────

function buildOwnerAcceptedEmailHtml(booking: BookingRow): string {
  const name = escapeHtml(booking.customer_name);
  const email = escapeHtml(booking.customer_email);
  const phone = escapeHtml(booking.customer_phone);
  const service = escapeHtml(booking.service || '');
  const dateFormatted = formatDate(booking.date);
  const time = escapeHtml(booking.time_slot || '');

  return `<!DOCTYPE html><html><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1.0"/></head>
<body style="margin:0;padding:0;background:${LIGHT};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${LIGHT};padding:32px 16px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 2px 18px rgba(0,0,0,.06);">
<tr><td style="background:${DARK};padding:28px 32px;text-align:center;">
  <div style="font-family:Georgia,'Times New Roman',serif;font-size:20px;letter-spacing:.08em;color:#ffffff;">Lani <span style="color:${GOLD};">Stylez</span></div>
  <div style="color:rgba(255,255,255,.55);font-size:11px;letter-spacing:.15em;text-transform:uppercase;margin-top:4px;">Booking Accepted</div>
</td></tr>
<tr><td style="padding:28px 32px;">
  <h2 style="font-family:Georgia,'Times New Roman',serif;font-size:20px;color:${DARK};margin:0 0 12px;">Appointment Confirmed ✓</h2>
  <p style="font-size:14px;line-height:1.7;color:#555;margin:0 0 20px;">You accepted this booking. The customer has been notified and sent the deposit payment link. A calendar invite (.ics) is attached — open it to add the event to Google Calendar, Apple Calendar or Outlook.</p>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${LIGHT};border-radius:8px;">
    <tr><td style="padding:12px 20px;border-bottom:1px solid rgba(0,0,0,.06);"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Customer</span><br/><span style="font-size:15px;color:${DARK};font-weight:600;">${name}</span></td></tr>
    <tr><td style="padding:12px 20px;border-bottom:1px solid rgba(0,0,0,.06);"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Email</span><br/><span style="font-size:14px;color:#555;">${email}</span></td></tr>
    <tr><td style="padding:12px 20px;border-bottom:1px solid rgba(0,0,0,.06);"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Phone</span><br/><span style="font-size:14px;color:#555;">${phone}</span></td></tr>
    <tr><td style="padding:12px 20px;border-bottom:1px solid rgba(0,0,0,.06);"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Service(s)</span><br/><span style="font-size:15px;color:${DARK};font-weight:600;">${service}</span></td></tr>
    <tr><td style="padding:12px 20px;border-bottom:1px solid rgba(0,0,0,.06);"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Date</span><br/><span style="font-size:15px;color:${DARK};font-weight:600;">${dateFormatted}</span></td></tr>
    <tr><td style="padding:12px 20px;"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Time</span><br/><span style="font-size:15px;color:${DARK};font-weight:600;">${time} <span style="color:#888;font-weight:400;">(3 hr block)</span></span></td></tr>
  </table>
</td></tr>
<tr><td style="background:${DARK};padding:20px 32px;text-align:center;">
  <div style="font-size:12px;color:rgba(255,255,255,.4);">Calendar invite attached · Timezone: America/Toronto</div>
</td></tr>
</table></td></tr></table></body></html>`;
}

// ── Decline email ───────────────────────────────────────────────────────

function buildDeclineEmailHtml(booking: BookingRow): string {
  const firstName = escapeHtml(getFirstName(booking.customer_name));
  const service = escapeHtml(booking.service || '');
  const dateFormatted = formatDate(booking.date);
  const time = escapeHtml(booking.time_slot || '');

  return `<!DOCTYPE html><html><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1.0"/></head>
<body style="margin:0;padding:0;background:${LIGHT};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${LIGHT};padding:32px 16px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 2px 18px rgba(0,0,0,.06);">
<tr><td style="background:${DARK};padding:32px 32px 28px;text-align:center;">
  <div style="font-family:Georgia,'Times New Roman',serif;font-size:22px;letter-spacing:.08em;color:#ffffff;margin-bottom:4px;">Lani <span style="color:${GOLD};">Stylez</span></div>
  <div style="color:rgba(255,255,255,.55);font-size:11px;letter-spacing:.15em;text-transform:uppercase;">Hamilton's Premier Hair Styling Experience</div>
</td></tr>
<tr><td style="padding:32px;">
  <h1 style="font-family:Georgia,'Times New Roman',serif;font-size:22px;color:${DARK};margin:0 0 16px;">Hi ${firstName},</h1>
  <p style="font-size:15px;line-height:1.7;color:#2C2C2C;margin:0 0 16px;">Unfortunately, we are unable to accommodate your booking for <strong>${service}</strong> on <strong>${dateFormatted}</strong> at <strong>${time}</strong>.</p>
  <p style="font-size:15px;line-height:1.7;color:#2C2C2C;margin:0 0 24px;">We apologize for the inconvenience. If you'd like to try a different date or time, please visit <a href="https://lanistylez.com/#booking" style="color:${GOLD};font-weight:600;">lanistylez.com</a> to submit a new request.</p>
  <p style="font-size:14px;line-height:1.6;color:#555;margin:0;">Questions? Call/text <strong style="color:${GOLD};">(416) 473-4578</strong> or email <strong style="color:${GOLD};">lanistylez2@gmail.com</strong></p>
</td></tr>
<tr><td style="background:${DARK};padding:24px 32px;text-align:center;">
  <div style="font-family:Georgia,'Times New Roman',serif;font-size:16px;color:#ffffff;margin-bottom:6px;">Lani <span style="color:${GOLD};">Stylez</span></div>
  <div style="font-size:12.5px;color:rgba(255,255,255,.5);line-height:1.7;">550 Upper James Street, Hamilton, ON<br/>+1 416 473-4578</div>
</td></tr>
</table></td></tr></table></body></html>`;
}

// ── Resend helper ───────────────────────────────────────────────────────

interface ResendAttachment { filename: string; content: string; }

async function sendEmail(
  to: string,
  subject: string,
  html: string,
  attachments?: ResendAttachment[],
): Promise<void> {
  if (!RESEND_API_KEY) throw new Error('RESEND_API_KEY not set');
  const payload: Record<string, unknown> = {
    from: 'Lani Stylez <bookings@lanistylez.com>',
    to: [to], subject, html,
  };
  if (attachments && attachments.length > 0) payload.attachments = attachments;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend ${res.status}: ${body}`);
  }
}

// ── Main handler ────────────────────────────────────────────────────────

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  const bookingId = url.searchParams.get('id') ?? '';
  const action = url.searchParams.get('action') ?? '';
  const token = url.searchParams.get('token') ?? '';

  if (!bookingId || !action || !token) {
    return new Response(brandedPage('Invalid Link', '<h1>Invalid Link</h1><p>This link is missing required parameters.</p>'), {
      status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }

  if (action !== 'accept' && action !== 'decline') {
    return new Response(brandedPage('Invalid Action', '<h1>Invalid Action</h1><p>Action must be "accept" or "decline".</p>'), {
      status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }

  // Verify HMAC
  if (!BOOKING_ACTION_SECRET) {
    console.error('BOOKING_ACTION_SECRET not set');
    return new Response(brandedPage('Server Error', '<h1>Configuration Error</h1><p>Please contact the site administrator.</p>'), {
      status: 500, headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }

  const expectedToken = await hmacSha256(BOOKING_ACTION_SECRET, bookingId);
  if (token !== expectedToken) {
    return new Response(brandedPage('Unauthorized', '<h1>Invalid Token</h1><p>This link is invalid or has expired.</p>'), {
      status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }

  // Fetch booking
  const sb = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: booking, error: fetchErr } = await sb
    .from('bookings')
    .select('id, customer_name, customer_email, customer_phone, service, date, time_slot, status')
    .eq('id', bookingId)
    .single();

  if (fetchErr || !booking) {
    return new Response(brandedPage('Not Found', '<h1>Booking Not Found</h1><p>This booking could not be found.</p>'), {
      status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }

  const b = booking as BookingRow;

  // Already actioned?
  if (b.status !== 'pending') {
    const statusLabel = b.status.charAt(0).toUpperCase() + b.status.slice(1);
    return new Response(brandedPage(`Already ${statusLabel}`, `<h1>Already ${statusLabel}</h1><p>This booking for <span class="detail">${escapeHtml(b.customer_name)}</span> has already been ${b.status}.</p>`), {
      status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }

  try {
    if (action === 'accept') {
      // Update status
      const { error: updateErr } = await sb
        .from('bookings')
        .update({ status: 'accepted' })
        .eq('id', bookingId);
      if (updateErr) throw updateErr;

      // Build .ics calendar invite
      const icsContent = buildIcs(b);
      const icsBase64 = utf8ToBase64(icsContent);
      const icsFilename = icsFileName(b);
      const icsDataUri = `data:text/calendar;charset=utf-8;base64,${icsBase64}`;

      // Send confirmation email to customer with deposit link (no .ics)
      await sendEmail(
        b.customer_email,
        'Booking Confirmed — Lani Stylez',
        buildConfirmationEmailHtml(b),
      );

      // Send confirmation to Lani with the .ics attachment (fire-and-forget on failure)
      try {
        await sendEmail(
          'lanistylez2@gmail.com',
          `Booking Accepted — ${b.customer_name} — ${formatDate(b.date)}`,
          buildOwnerAcceptedEmailHtml(b),
          [{ filename: icsFilename, content: icsBase64 }],
        );
      } catch (err) {
        console.error('Failed to send owner acceptance email:', err);
      }

      return new Response(brandedPage('Booking Accepted', `
        <h1>Booking Accepted ✓</h1>
        <p>A confirmation email with the payment link has been sent to <span class="detail">${escapeHtml(b.customer_name)}</span> at <span class="detail">${escapeHtml(b.customer_email)}</span>.</p>
        <p style="margin-top:1rem;font-size:.85rem;color:rgba(255,255,255,.45);">${escapeHtml(b.service)} · ${formatDate(b.date)} · ${escapeHtml(b.time_slot)}</p>
        <a href="${icsDataUri}" download="${icsFilename}" style="display:inline-block;background:${GOLD};color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:5px;margin-top:1.75rem;font-family:Georgia,'Times New Roman',serif;font-size:.95rem;font-weight:600;letter-spacing:.02em;">📅 Add to Calendar</a>
        <p style="margin-top:.9rem;font-size:.72rem;color:rgba(255,255,255,.35);">Works with Google Calendar, Apple Calendar &amp; Outlook. Timezone: America/Toronto.</p>
      `), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

    } else {
      // Decline
      const { error: updateErr } = await sb
        .from('bookings')
        .update({ status: 'declined' })
        .eq('id', bookingId);
      if (updateErr) throw updateErr;

      // Send decline email
      await sendEmail(
        b.customer_email,
        'Booking Update — Lani Stylez',
        buildDeclineEmailHtml(b),
      );

      return new Response(brandedPage('Booking Declined', `
        <h1>Booking Declined</h1>
        <p>A notification has been sent to <span class="detail">${escapeHtml(b.customer_name)}</span>.</p>
        <p style="margin-top:1rem;font-size:.85rem;color:rgba(255,255,255,.45);">${escapeHtml(b.service)} · ${formatDate(b.date)} · ${escapeHtml(b.time_slot)}</p>
      `), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
  } catch (err) {
    console.error('booking-action error:', err);
    return new Response(brandedPage('Error', `<h1>Something Went Wrong</h1><p>Please try again or contact support.</p><p style="font-size:.8rem;color:rgba(255,255,255,.3);margin-top:1rem;">${escapeHtml(String(err))}</p>`), {
      status: 500, headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────
// Deploy:
//   supabase functions deploy booking-action --project-ref roxbhzmdawiaxixeuhob
// ─────────────────────────────────────────────────────────────────────────
