// v11 (17 Dec 2026, item 22.7, Vamsee 17 Dec: "lock the six unused functions"): verify_jwt on
//   and service role only (no caller found; kept, not deleted). Logic unchanged from the live v10.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
// FW Map Proxy — fetches bike location data from Metabase and returns JSON
// Solves CORS: browser calls this edge function instead of Metabase directly
const METABASE_URL = "http://metabaselatest-dy7gqwqrma-el.a.run.app/api/public/card/18f2864d-eab9-44f9-806c-edd1542dee88/query/json?parameters=%5B%5D";
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "https://bounceops.online",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type"
};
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
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: CORS_HEADERS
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
  try {
    console.log("Fetching FW map data from Metabase...");
    const mbRes = await fetch(METABASE_URL);
    if (!mbRes.ok) throw new Error(`Metabase error: ${mbRes.status} ${mbRes.statusText}`);
    const data = await mbRes.json();
    console.log(`Rows returned: ${Array.isArray(data) ? data.length : "N/A"}`);
    return new Response(JSON.stringify(data), {
      headers: {
        ...CORS_HEADERS,
        "Content-Type": "application/json"
      }
    });
  } catch (err) {
    console.error("Error:", String(err));
    return new Response(JSON.stringify({
      error: String(err)
    }), {
      status: 500,
      headers: {
        ...CORS_HEADERS,
        "Content-Type": "application/json"
      }
    });
  }
});
