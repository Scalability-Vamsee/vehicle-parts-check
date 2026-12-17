// v4 (17 Dec 2026, item 22.7, Claude helper F2; Vamsee: "Add all QC pending to task list and go ahead"): verify_jwt on
//   and a caller check: service role (cron 42, Vault secret service_role_key). Sync logic unchanged from the live v3.
// rfd-check-sync — RFD Violation Check: sync Metabase question to rfd_violations_cache
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
const METABASE_URL = "http://metabaselatest-dy7gqwqrma-el.a.run.app/api/public/card/0cfdcf89-0134-445c-9044-7e5c3f4cb5ea/query/csv?parameters=%5B%5D";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const BATCH_SIZE = 500;
function parseCSVLine(line) {
  const result = [];
  let current = "", inQuotes = false;
  for(let i = 0; i < line.length; i++){
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else current += ch;
  }
  result.push(current.trim());
  return result;
}
function coerce(val) {
  if (val === '' || val === 'null' || val === 'NULL') return null;
  const num = Number(val);
  return !isNaN(num) && val !== '' ? num : val;
}
function parseBool(val) {
  if (val === '' || val === 'null' || val === 'NULL') return null;
  return val.toLowerCase() === 'true';
}
// ── Caller check (item 22.7, 17 Dec 2026): verify_jwt is on (the gateway checks the signature) and the token's role
// must be service_role. pg_cron job 42 sends the Vault secret service_role_key; the public anon key gets 401. ──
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
  const t0 = Date.now();
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  try {
    const res = await fetch(METABASE_URL);
    if (!res.ok) throw new Error(`Metabase fetch failed: ${res.status}`);
    const csv = await res.text();
    const lines = csv.split('\n').filter((l)=>l.trim().length > 0);
    if (lines.length < 2) throw new Error('No data rows');
    const headers = parseCSVLine(lines[0]);
    const ci = {};
    headers.forEach((h, i)=>{
      ci[h] = i;
    });
    const v = (row, col)=>ci[col] !== undefined ? coerce(row[ci[col]]) : null;
    const vb = (row, col)=>ci[col] !== undefined ? parseBool(row[ci[col]]) : null;
    const records = lines.slice(1).map(parseCSVLine).filter((row)=>{
      const reg = String(row[ci['reg_number']] ?? '');
      return !reg.toLowerCase().startsWith('testbike');
    }).map((row)=>({
        bike_id: v(row, 'bike_id'),
        reg_number: v(row, 'reg_number'),
        hub_id: v(row, 'hub_id'),
        vehicle_status: v(row, 'vehicle_status'),
        rental_status: v(row, 'rental_status'),
        iot_provider: v(row, 'iot_provider'),
        iot_glue_check_needed: vb(row, 'iot_glue_check_needed'),
        regen_60a_check_needed: vb(row, 'regen_60a_check_needed'),
        previous_vehicle_status: v(row, 'previous_vehicle_status'),
        ops_last_status: v(row, 'ops_last_status'),
        activated_by: v(row, 'activated_by'),
        activated_at: v(row, 'activated_at'),
        jc_id: v(row, 'jc_id'),
        jc_ref: v(row, 'jc_ref'),
        jc_status: v(row, 'jc_status'),
        jc_created_at: v(row, 'jc_created_at'),
        total_cost: v(row, 'total_cost'),
        jc_log_status: v(row, 'jc_log_status'),
        technician_name: v(row, 'technician_name'),
        rfd_validation_status: v(row, 'rfd_validation_status'),
        jc_log_at: v(row, 'jc_log_at'),
        jc_billed: vb(row, 'jc_billed'),
        iot_ok: vb(row, 'iot_ok'),
        mcu_ok: vb(row, 'mcu_ok')
      }));
    const { error: delErr } = await supabase.from('rfd_violations_cache').delete().gte('bike_id', 0);
    if (delErr) throw new Error(`Delete failed: ${delErr.message}`);
    for(let i = 0; i < records.length; i += BATCH_SIZE){
      const { error } = await supabase.from('rfd_violations_cache').insert(records.slice(i, i + BATCH_SIZE));
      if (error) throw new Error(`Insert batch ${Math.floor(i / BATCH_SIZE) + 1} failed: ${error.message}`);
    }
    return new Response(JSON.stringify({
      success: true,
      count: records.length,
      ms: Date.now() - t0
    }), {
      headers: {
        'Content-Type': 'application/json'
      }
    });
  } catch (err) {
    return new Response(JSON.stringify({
      success: false,
      error: String(err)
    }), {
      status: 500,
      headers: {
        'Content-Type': 'application/json'
      }
    });
  }
});
