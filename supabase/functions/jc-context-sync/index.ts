// v7 (17 Dec 2026, item 22.7, Vamsee 17 Dec: "lock the six unused functions"): verify_jwt on
//   and service role only (no caller found; kept, not deleted). Logic unchanged from the live v6.
// jc-context-sync — syncs 3 investigation context tables for the JC Approval Check page
// Tables: jc_booking_history, jc_ops_log, jc_jc_status_log
// Cron: every 15 min (job ID 28)
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
const MB_BASE = "https://metabaselatest-dy7gqwqrma-el.a.run.app/api/public/card";
const MB_SUFFIX = "/query/csv?parameters=%5B%5D";
const CARD_BOOKING = `${MB_BASE}/c1efbecd-4686-49da-8117-795ba4a7e2f2${MB_SUFFIX}`;
const CARD_OPS = `${MB_BASE}/98f2dc7c-a97f-47e8-9995-96e8aa19c56a${MB_SUFFIX}`;
const CARD_JC_LOG = `${MB_BASE}/b1470077-f81c-4484-b78a-b5a86124d20c${MB_SUFFIX}`;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
async function writeHeartbeat(sb, status, durationMs, rowsAffected = null, errorMessage = null) {
  try {
    await sb.from('sync_heartbeats').insert({
      function_name: 'jc-context-sync',
      status,
      duration_ms: durationMs,
      rows_affected: rowsAffected,
      error_message: errorMessage,
      synced_at: new Date().toISOString()
    });
  } catch (_) {}
}
function parseCSVLine(line) {
  const result = [];
  let current = "";
  let inQuotes = false;
  for(let i = 0; i < line.length; i++){
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}
function coerce(val) {
  if (val === "" || val === "null" || val === "NULL") return null;
  return val;
}
function numOrNull(s) {
  if (s === null || s === "") return null;
  const n = Number(s);
  return isNaN(n) ? null : n;
}
async function syncTable(sb, url, tableName, mapRow) {
  const mbRes = await fetch(url);
  if (!mbRes.ok) throw new Error(`${tableName}: Metabase ${mbRes.status} ${mbRes.statusText}`);
  const csvText = await mbRes.text();
  const lines = csvText.split("\n").filter((l)=>l.trim().length > 0);
  if (lines.length < 2) return 0;
  const headers = parseCSVLine(lines[0]);
  const ci = {};
  headers.forEach((h, i)=>{
    ci[h] = i;
  });
  const v = (row, col)=>ci[col] !== undefined ? coerce(row[ci[col]]) : null;
  const records = lines.slice(1).map(parseCSVLine).map((row)=>mapRow(row, ci)).filter((r)=>r.id !== null && r.id !== undefined);
  const { error: delErr } = await sb.from(tableName).delete().neq('id', 0);
  if (delErr) throw new Error(`${tableName} delete: ${delErr.message}`);
  const BATCH = 500;
  for(let i = 0; i < records.length; i += BATCH){
    const { error: insErr } = await sb.from(tableName).insert(records.slice(i, i + BATCH));
    if (insErr) throw new Error(`${tableName} insert @${i}: ${insErr.message}`);
  }
  return records.length;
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
  const t0 = Date.now();
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  const results = {};
  const errors = [];
  // Table A: jc_booking_history
  try {
    results.booking = await syncTable(supabase, CARD_BOOKING, 'jc_booking_history', (row, ci)=>{
      const v = (col)=>ci[col] !== undefined ? coerce(row[ci[col]]) : null;
      return {
        id: numOrNull(v('id')),
        reg_number: v('reg_number'),
        bike_id: numOrNull(v('bike_id')),
        status: v('status'),
        booking_started_at_ist: v('booking_started_at_ist'),
        booking_ended_at_ist: v('booking_ended_at_ist'),
        created_for_bike_change: v('created_for_bike_change'),
        intrip_dues: v('intrip_dues')
      };
    });
  } catch (e) {
    errors.push(String(e));
  }
  // Table B: jc_ops_log
  try {
    results.ops = await syncTable(supabase, CARD_OPS, 'jc_ops_log', (row, ci)=>{
      const v = (col)=>ci[col] !== undefined ? coerce(row[ci[col]]) : null;
      return {
        id: numOrNull(v('id')),
        reg_number: v('reg_number'),
        bike_id: numOrNull(v('bike_id')),
        previous_vehicle_status: v('previous_vehicle_status'),
        new_vehicle_status: v('new_vehicle_status'),
        hub_name: v('hub_name'),
        performed_by_name: v('performed_by_name'),
        created_at_ist: v('created_at_ist')
      };
    });
  } catch (e) {
    errors.push(String(e));
  }
  // Table C: jc_jc_status_log
  try {
    results.jclog = await syncTable(supabase, CARD_JC_LOG, 'jc_jc_status_log', (row, ci)=>{
      const v = (col)=>ci[col] !== undefined ? coerce(row[ci[col]]) : null;
      return {
        id: numOrNull(v('id')),
        reg_number: v('reg_number'),
        job_card_id: v('job_card_id'),
        new_status: v('new_status'),
        technician_name: v('technician_name'),
        dmsjcid: v('dmsjcid'),
        remarks: v('remarks'),
        created_at_ist: v('created_at_ist')
      };
    });
  } catch (e) {
    errors.push(String(e));
  }
  const status = errors.length === 0 ? 'success' : Object.keys(results).length > 0 ? 'partial' : 'error';
  const totalRows = Object.values(results).reduce((a, b)=>a + b, 0);
  await writeHeartbeat(supabase, status, Date.now() - t0, totalRows, errors.length ? errors.join(' | ') : null);
  return new Response(JSON.stringify({
    success: errors.length === 0,
    results,
    errors
  }), {
    status: errors.length === 3 ? 500 : 200,
    headers: {
      "Content-Type": "application/json"
    }
  });
});
