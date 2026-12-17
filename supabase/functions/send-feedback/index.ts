// v8 (17 Dec 2026, item 22.7, Claude helper F2; Vamsee: "Add all QC pending to task list and go ahead"): verify_jwt on
//   and a caller check: signed-in user with feature incentive-tech/incentive-v2/incentive-admin or superadmin. Logic unchanged from the live v7.
// send-feedback — saves technician feedback to DB and emails vamsee@bounceshare.com
// verify_jwt: false  (called with anon key from incentive.html)
import { createClient } from 'jsr:@supabase/supabase-js@2';
const SB_URL = Deno.env.get('SUPABASE_URL');
const SB_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const RESEND_KEY = Deno.env.get('RESEND_API_KEY');
const FROM_EMAIL = Deno.env.get('NUDGE_FROM_EMAIL') ?? 'incentive@bounceops.online';
const FEEDBACK_TO = 'vamsee@bounceshare.com';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type'
};
// ── Caller check (item 22.7, 17 Dec 2026): verify_jwt is on (the gateway checks the signature). Allowed: the service
// role (no cron job), or a signed-in user of v8/incentive.html (feedback) with feature incentive-tech/incentive-v2/incentive-admin
// or a superadmin (public.user_has_feature, run with the caller's own token). The public anon key gets 401. ──
function tokenClaims(req) {
  const h = req.headers.get('Authorization') ?? '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
  const part = tok.split('.')[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - part.length % 4) % 4);
    return JSON.parse(atob(b64));
  } catch  {
    return null;
  }
}
const PAGE_FEATURES = ['incentive-tech', 'incentive-v2', 'incentive-admin'];
async function callerAllowed(req) {
  const c = tokenClaims(req);
  if (!c) return false;
  if (c.role === 'service_role') return true;
  if (c.role !== 'authenticated' || !c.sub) return false;
  const asUser = createClient(Deno.env.get('SUPABASE_URL'), Deno.env.get('SUPABASE_ANON_KEY'), {
    global: { headers: { Authorization: req.headers.get('Authorization') } },
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const { data, error } = await asUser.rpc('user_has_feature', { p_keys: PAGE_FEATURES });
  return !error && data === true;
}
Deno.serve(async (req)=>{
  if (req.method === 'OPTIONS') return new Response(null, {
    status: 204,
    headers: CORS
  });
  if (!await callerAllowed(req)) return new Response(JSON.stringify({
    error: 'forbidden'
  }), {
    status: 401,
    headers: {
      ...CORS,
      'Content-Type': 'application/json'
    }
  });
  try {
    const { tech_name, email, hub_name, message, audio_url } = await req.json();
    if (!message?.trim() && !audio_url) {
      return new Response(JSON.stringify({
        error: 'Message or audio required'
      }), {
        status: 400,
        headers: {
          ...CORS,
          'Content-Type': 'application/json'
        }
      });
    }
    const sb = createClient(SB_URL, SB_SERVICE_KEY);
    // 1. Persist to DB (text + optional audio URL)
    const { error: dbErr } = await sb.from('incentive_feedback').insert({
      tech_name: tech_name || null,
      email: email || null,
      hub_name: hub_name || null,
      message: message?.trim() || null,
      audio_url: audio_url || null
    });
    if (dbErr) console.error('DB insert error:', dbErr.message);
    // 2. Email Vamsee via Resend
    const displayName = tech_name || email || 'Unknown';
    const audioSection = audio_url ? `<div style="margin-top:16px;padding:14px;background:#F0F9FF;border-left:4px solid #0891B2;border-radius:0 8px 8px 0;">
           <p style="margin:0 0 8px;font-size:12px;font-weight:700;color:#0369A1;text-transform:uppercase;letter-spacing:.5px;">🎙 Audio Recording</p>
           <a href="${audio_url}" style="display:inline-block;background:#0891B2;color:#fff;padding:8px 16px;border-radius:8px;font-size:13px;font-weight:700;text-decoration:none;">▶ Play Recording</a>
           <p style="margin:6px 0 0;font-size:11px;color:#6B7280;">Or copy link: ${audio_url}</p>
         </div>` : '';
    const textSection = message?.trim() ? `<div style="padding:16px;background:#FEF2F2;border-left:4px solid #E8191C;border-radius:0 8px 8px 0;margin-bottom:${audio_url ? '0' : '0'};">
           <p style="margin:0;font-size:14px;color:#111827;line-height:1.7;">${message.trim().replace(/\n/g, '<br>')}</p>
         </div>` : `<p style="color:#6B7280;font-size:13px;font-style:italic;">(No text — audio only)</p>`;
    const emailRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${RESEND_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: FROM_EMAIL,
        to: FEEDBACK_TO,
        subject: `\u{1F4AC} Incentive Feedback — ${displayName}${audio_url ? ' \u{1F399}' : ''}`,
        html: `
<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#F9FAFB;font-family:Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 16px;">
<table width="100%" style="max-width:480px;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.08);">

  <tr><td style="background:#E8191C;padding:20px 24px;">
    <p style="margin:0;color:#fff;font-size:12px;letter-spacing:1px;text-transform:uppercase;">Bounce Fleet · Technician Feedback</p>
    <h2 style="margin:6px 0 0;color:#fff;font-size:20px;">\u{1F4AC} New Feedback${audio_url ? ' \u{1F399}' : ''}</h2>
  </td></tr>

  <tr><td style="padding:24px;">
    <table width="100%" style="font-size:13px;border-collapse:collapse;margin-bottom:16px;">
      <tr><td style="padding:5px 0;color:#6B7280;font-weight:700;width:80px;">Name</td>
          <td style="padding:5px 0;color:#111827;">${tech_name || '—'}</td></tr>
      <tr><td style="padding:5px 0;color:#6B7280;font-weight:700;">Email</td>
          <td style="padding:5px 0;color:#111827;">${email || '—'}</td></tr>
      <tr><td style="padding:5px 0;color:#6B7280;font-weight:700;">Hub</td>
          <td style="padding:5px 0;color:#111827;">${hub_name || '—'}</td></tr>
    </table>
    ${textSection}
    ${audioSection}
  </td></tr>

  <tr><td style="background:#F9FAFB;padding:12px 24px;border-top:1px solid #E5E7EB;text-align:center;">
    <p style="margin:0;font-size:11px;color:#9CA3AF;">Bounce Fleet Operations · bounceops.online</p>
  </td></tr>

</table>
</td></tr></table>
</body></html>`
      })
    });
    if (!emailRes.ok) {
      const errBody = await emailRes.text();
      console.error('Resend error:', errBody);
    }
    console.log(`send-feedback: saved + emailed for ${displayName}${audio_url ? ' (with audio)' : ''}`);
    return new Response(JSON.stringify({
      ok: true
    }), {
      status: 200,
      headers: {
        ...CORS,
        'Content-Type': 'application/json'
      }
    });
  } catch (e) {
    console.error('send-feedback fatal:', e);
    return new Response(JSON.stringify({
      error: String(e)
    }), {
      status: 500,
      headers: {
        ...CORS,
        'Content-Type': 'application/json'
      }
    });
  }
});
