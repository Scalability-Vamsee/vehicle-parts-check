// v11 (17 Dec 2026, item 22.7, Vamsee 17 Dec: "lock the six unused functions"): verify_jwt on
//   and service role only (no caller found; kept, not deleted). Logic unchanged from the live v10.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const ALERT_EMAIL = "vamsee@scalability.club";
const FROM_EMAIL = "alerts@bounceops.online";
async function sendAlert(subject, body) {
  if (!RESEND_API_KEY) {
    console.error("RESEND_API_KEY not set");
    return;
  }
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${RESEND_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: FROM_EMAIL,
      to: [
        ALERT_EMAIL
      ],
      subject,
      html: `<p>${body}</p><p><small>Checked at ${new Date().toISOString()} UTC</small></p>`
    })
  });
  console.log("Alert sent:", subject);
}
// ── Caller check (item 22.7, 17 Dec 2026): no caller found on 17 Dec (no cron job, page or function; no request in
// the 7 days of logs), so the function is locked to the service role (Vamsee 17 Dec: lock, do not delete).
// verify_jwt is on (the gateway checks the signature); the public anon key gets 401. ──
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
const callerAllowed = async (req)=>tokenClaims(req)?.role === 'service_role';
Deno.serve(async (req)=>{
  if (!await callerAllowed(req)) return new Response(JSON.stringify({
    error: 'forbidden'
  }), {
    status: 401,
    headers: {
      'Content-Type': 'application/json'
    }
  });
  const start = Date.now();
  try {
    const sb = createClient(SUPABASE_URL, SERVICE_KEY);
    const { error } = await sb.from("bike_rider_cache").select("chassis_number").limit(1);
    if (error) throw new Error(error.message);
    const ms = Date.now() - start;
    console.log(`DB healthy — ${ms}ms`);
    return new Response(JSON.stringify({
      ok: true,
      latency_ms: ms
    }), {
      headers: {
        "Content-Type": "application/json"
      }
    });
  } catch (err) {
    const msg = String(err);
    console.error("DB health check FAILED:", msg);
    await sendAlert("🚨 Supabase DB Down — bounceops.online", `<strong>Database health check failed.</strong><br><br>Error: <code>${msg}</code><br><br>Check: <a href="https://status.supabase.com">status.supabase.com</a>`);
    return new Response(JSON.stringify({
      ok: false,
      error: msg
    }), {
      status: 503,
      headers: {
        "Content-Type": "application/json"
      }
    });
  }
});
