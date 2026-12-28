// ─────────────────────────────────────────────────────────────────────────
// notify-booking — Supabase Edge Function
//
// Called after a new row lands in `bookings`. It does two things:
//   1. Emails the owner a branded "New Booking Request" with Accept/Decline
//      buttons via Resend.
//   2. Emails the customer a "Booking Request Received" acknowledgement
//      (no deposit link — that comes after Lani accepts).
//
// ── SECRETS REQUIRED ──
//   RESEND_API_KEY         — Resend API key
//   BOOKING_ACTION_SECRET  — HMAC key for accept/decline token
// ─────────────────────────────────────────────────────────────────────────

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY');
const BOOKING_ACTION_SECRET = Deno.env.get('BOOKING_ACTION_SECRET') ?? '';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const sbAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const GOLD = '#B8924A';
const DARK = '#0f0f0f';
const LIGHT = '#F7F3EE';

const FUNCTION_BASE = 'https://roxbhzmdawiaxixeuhob.supabase.co/functions/v1/booking-action';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

interface BookingPayload {
  booking_id?: string;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  service: string;
  date: string;
  time_slot: string;
  notes?: string;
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

function formatDate(dateStr: string): string {
  try {
    return new Date(`${dateStr}T12:00:00`).toLocaleDateString('en-US', {
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    });
  } catch { return dateStr; }
}

function escapeHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function getFirstName(name: string): string {
  return (name || '').trim().split(' ')[0] || 'there';
}

// ── 1. Branded owner email with Accept/Decline buttons via Resend ──────

function buildOwnerEmailHtml(booking: BookingPayload, acceptUrl: string, declineUrl: string): string {
  const name = escapeHtml(booking.customer_name);
  const email = escapeHtml(booking.customer_email);
  const phone = escapeHtml(booking.customer_phone);
  const service = escapeHtml(booking.service);
  const dateFormatted = formatDate(booking.date);
  const time = escapeHtml(booking.time_slot);
  const notes = booking.notes ? escapeHtml(booking.notes) : '';

  const notesRow = notes
    ? `<tr><td style="padding:12px 20px;"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Notes</span><br/><span style="font-size:14px;color:#555;line-height:1.5;">${notes}</span></td></tr>`
    : '';

  return `<!DOCTYPE html><html><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1.0"/></head>
<body style="margin:0;padding:0;background:${LIGHT};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${LIGHT};padding:32px 16px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 2px 18px rgba(0,0,0,.06);">

<tr><td style="background:${DARK};padding:28px 32px;text-align:center;">
  <div style="font-family:Georgia,'Times New Roman',serif;font-size:20px;letter-spacing:.08em;color:#ffffff;">Lani <span style="color:${GOLD};">Stylez</span></div>
  <div style="color:rgba(255,255,255,.55);font-size:11px;letter-spacing:.15em;text-transform:uppercase;margin-top:4px;">New Booking Request</div>
</td></tr>

<tr><td style="padding:28px 32px 0;">
  <h2 style="font-family:Georgia,'Times New Roman',serif;font-size:20px;color:${DARK};margin:0 0 20px;">Booking Details</h2>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${LIGHT};border-radius:8px;">
    <tr><td style="padding:12px 20px;border-bottom:1px solid rgba(0,0,0,.06);"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Customer</span><br/><span style="font-size:15px;color:${DARK};font-weight:600;">${name}</span></td></tr>
    <tr><td style="padding:12px 20px;border-bottom:1px solid rgba(0,0,0,.06);"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Email</span><br/><span style="font-size:14px;color:#555;">${email}</span></td></tr>
    <tr><td style="padding:12px 20px;border-bottom:1px solid rgba(0,0,0,.06);"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Phone</span><br/><span style="font-size:14px;color:#555;">${phone}</span></td></tr>
    <tr><td style="padding:12px 20px;border-bottom:1px solid rgba(0,0,0,.06);"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Service(s)</span><br/><span style="font-size:15px;color:${DARK};font-weight:600;">${service}</span></td></tr>
    <tr><td style="padding:12px 20px;border-bottom:1px solid rgba(0,0,0,.06);"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Date</span><br/><span style="font-size:15px;color:${DARK};font-weight:600;">${dateFormatted}</span></td></tr>
    <tr><td style="padding:12px 20px;${notes ? 'border-bottom:1px solid rgba(0,0,0,.06);' : ''}"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Time</span><br/><span style="font-size:15px;color:${DARK};font-weight:600;">${time}</span></td></tr>
    ${notesRow}
  </table>
</td></tr>

<tr><td style="padding:28px 32px;text-align:center;">
  <!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" href="${acceptUrl}" style="height:48px;v-text-anchor:middle;width:100%;" arcsize="12%" fillcolor="#2d8a4e"><center style="color:#ffffff;font-family:Georgia,serif;font-size:16px;font-weight:bold;">✓ Accept Booking</center></v:roundrect><![endif]-->
  <!--[if !mso]><!--><a href="${acceptUrl}" style="display:block;background:#2d8a4e;color:#ffffff;text-decoration:none;padding:16px 32px;border-radius:6px;font-family:Georgia,'Times New Roman',serif;font-size:16px;font-weight:600;text-align:center;min-height:48px;line-height:48px;margin-bottom:12px;">✓ Accept Booking</a><!--<![endif]-->
  <!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" href="${declineUrl}" style="height:48px;v-text-anchor:middle;width:100%;" arcsize="12%" fillcolor="#c0392b"><center style="color:#ffffff;font-family:Georgia,serif;font-size:16px;font-weight:bold;">✕ Decline Booking</center></v:roundrect><![endif]-->
  <!--[if !mso]><!--><a href="${declineUrl}" style="display:block;background:#c0392b;color:#ffffff;text-decoration:none;padding:16px 32px;border-radius:6px;font-family:Georgia,'Times New Roman',serif;font-size:16px;font-weight:600;text-align:center;min-height:48px;line-height:48px;">✕ Decline Booking</a><!--<![endif]-->
</td></tr>

<tr><td style="background:${DARK};padding:20px 32px;text-align:center;">
  <div style="font-size:12px;color:rgba(255,255,255,.4);">Click a button above to respond. The customer will be notified automatically.</div>
</td></tr>

</table></td></tr></table></body></html>`;
}

async function sendOwnerEmail(booking: BookingPayload, acceptUrl: string, declineUrl: string): Promise<void> {
  if (!RESEND_API_KEY) {
    console.error('RESEND_API_KEY not set — skipping owner email.');
    return;
  }

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Lani Stylez <bookings@lanistylez.com>',
      to: ['lanistylez2@gmail.com'],
      subject: `New Booking Request — ${booking.customer_name} — ${booking.service}`,
      html: buildOwnerEmailHtml(booking, acceptUrl, declineUrl),
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend owner email ${res.status}: ${body}`);
  }
}

// ── 2. Customer "Request Received" acknowledgement (no deposit link) ────

function buildRequestReceivedEmailHtml(booking: BookingPayload): string {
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
  <h1 style="font-family:Georgia,'Times New Roman',serif;font-size:22px;color:${DARK};margin:0 0 16px;">Thank You, ${firstName}!</h1>
  <p style="font-size:15px;line-height:1.7;color:#2C2C2C;margin:0 0 20px;">Your booking request has been received. Here are your details:</p>

  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${LIGHT};border-radius:8px;margin-bottom:24px;">
    <tr><td style="padding:14px 20px;border-bottom:1px solid rgba(0,0,0,.06);"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Service(s)</span><br/><span style="font-size:15px;color:${DARK};font-weight:600;">${service}</span></td></tr>
    <tr><td style="padding:14px 20px;border-bottom:1px solid rgba(0,0,0,.06);"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Date</span><br/><span style="font-size:15px;color:${DARK};font-weight:600;">${dateFormatted}</span></td></tr>
    <tr><td style="padding:14px 20px;"><span style="font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#888;">Time</span><br/><span style="font-size:15px;color:${DARK};font-weight:600;">${time}</span></td></tr>
  </table>

  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-left:3px solid ${GOLD};background:rgba(184,146,74,0.06);border-radius:8px;">
    <tr><td style="padding:18px 22px;">
      <p style="font-size:14px;line-height:1.7;color:#2C2C2C;margin:0 0 8px;">
        <strong style="color:${GOLD};">What happens next?</strong>
      </p>
      <p style="font-size:14px;line-height:1.7;color:#555;margin:0;">
        Lani Stylez will review your request and get back to you shortly. Requests are typically confirmed within 1 hour during business hours (9 AM – 6 PM EST). You'll receive a confirmation email with your payment link once approved.
      </p>
    </td></tr>
  </table>

  <p style="font-size:14px;line-height:1.6;color:#555;margin:24px 0 0;">
    Questions? Call/text <strong style="color:${GOLD};">(416) 473-4578</strong> or email <strong style="color:${GOLD};">lanistylez2@gmail.com</strong>
  </p>
</td></tr>

<tr><td style="background:${DARK};padding:24px 32px;text-align:center;">
  <div style="font-family:Georgia,'Times New Roman',serif;font-size:16px;color:#ffffff;margin-bottom:6px;">Lani <span style="color:${GOLD};">Stylez</span></div>
  <div style="font-size:12.5px;color:rgba(255,255,255,.5);line-height:1.7;">550 Upper James Street, Hamilton, ON<br/>+1 416 473-4578</div>
</td></tr>

</table></td></tr></table></body></html>`;
}

async function sendCustomerAcknowledgement(booking: BookingPayload): Promise<void> {
  if (!RESEND_API_KEY) {
    console.error('RESEND_API_KEY not set — skipping customer acknowledgement.');
    return;
  }
  if (!booking.customer_email) {
    console.error('No customer_email — skipping acknowledgement.');
    return;
  }

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Lani Stylez <bookings@lanistylez.com>',
      to: [booking.customer_email],
      subject: 'Booking Request Received — Lani Stylez',
      html: buildRequestReceivedEmailHtml(booking),
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend customer ack ${res.status}: ${body}`);
  }
}

// ── Main handler ────────────────────────────────────────────────────────

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const booking: BookingPayload = await req.json();

    // Build accept/decline URLs with HMAC token
    let acceptUrl = '';
    let declineUrl = '';
    if (booking.booking_id && BOOKING_ACTION_SECRET) {
      const token = await hmacSha256(BOOKING_ACTION_SECRET, booking.booking_id);
      acceptUrl = `${FUNCTION_BASE}?id=${booking.booking_id}&action=accept&token=${token}`;
      declineUrl = `${FUNCTION_BASE}?id=${booking.booking_id}&action=decline&token=${token}`;
    }

    // 1. Send branded owner email with Accept/Decline buttons via Resend
    try {
      await sendOwnerEmail(booking, acceptUrl, declineUrl);
    } catch (err) {
      console.error('Failed to send owner email via Resend:', err);
    }

    // 2. Send customer a "request received" acknowledgement (no deposit link)
    try {
      await sendCustomerAcknowledgement(booking);
    } catch (err) {
      console.error('Failed to send customer acknowledgement via Resend:', err);
    }

    // 3. Upsert customer record (keeps customers table in sync with bookings)
    try {
      const { error: custErr } = await sbAdmin.rpc('upsert_customer_on_booking', {
        p_email: booking.customer_email,
        p_name: booking.customer_name,
        p_phone: booking.customer_phone,
      });
      if (custErr) throw custErr;
    } catch (err) {
      console.error('Failed to upsert customer:', err);
    }

    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    console.error('notify-booking error:', err);
    return new Response(JSON.stringify({ success: false, error: String(err) }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
