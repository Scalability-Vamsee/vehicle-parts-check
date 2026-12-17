// v10 (17 Dec 2026, item 22.7, Vamsee 17 Dec: "lock the six unused functions"): verify_jwt on
//   and service role only (no caller found; kept, not deleted). Logic unchanged from the live v9.
import { createClient } from 'jsr:@supabase/supabase-js@2';
const INCENTIVE_TECH_GROUP_ID = 'eaa3b153-1bc8-4979-9b11-ab95f018837a';
const REDIRECT_URL = 'https://bounceops.online/v8/incentive.html';
const EMAILS_TO_INVITE = [
  'gopinathm8123@gmail.com',
  'mdsufyaan789@gmail.com',
  'ajayyadavm800@gmail.com'
];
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
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'authorization, content-type'
      }
    });
  }
  if (!await callerAllowed(req)) return new Response(JSON.stringify({
    error: 'forbidden'
  }), {
    status: 401,
    headers: {
      'Content-Type': 'application/json'
    }
  });
  const supabase = createClient(Deno.env.get('SUPABASE_URL'), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'));
  const invited = [];
  const group_added = [];
  const failed = [];
  for (const email of EMAILS_TO_INVITE){
    const { data, error: inviteErr } = await supabase.auth.admin.inviteUserByEmail(email, {
      redirectTo: REDIRECT_URL
    });
    if (inviteErr) {
      failed.push({
        email,
        step: 'invite',
        error: inviteErr.message ?? String(inviteErr)
      });
      continue;
    }
    invited.push(email);
    const userId = data.user?.id;
    if (!userId) {
      failed.push({
        email,
        step: 'group',
        error: 'no user id'
      });
      continue;
    }
    const { error: groupErr } = await supabase.from('user_groups').upsert({
      user_id: userId,
      group_id: INCENTIVE_TECH_GROUP_ID
    }, {
      onConflict: 'user_id,group_id'
    });
    if (groupErr) {
      failed.push({
        email,
        step: 'group',
        error: groupErr.message ?? String(groupErr)
      });
    } else {
      group_added.push(email);
    }
  }
  return new Response(JSON.stringify({
    invited,
    group_added,
    failed,
    done_at: new Date().toISOString()
  }), {
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*'
    }
  });
});
