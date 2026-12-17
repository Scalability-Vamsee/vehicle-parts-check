// v26 (17 Dec 2026, item 22.7, Claude helper F2; Vamsee: "Add all QC pending to task list and go ahead"): verify_jwt on
//   and a caller check: service role (cron 104 and 105, Vault secret service_role_key) or signed-in user with feature maintenance or superadmin. Sync logic unchanged from the live v25.
// jc-history-sync v25 (10 Dec 2026): v24 plus ONE change: reg_number removed from CONFLICT_COLS_ARR (line identity is bike_id based).
// Requires the constraint jc_history_natural_key = UNIQUE NULLS NOT DISTINCT on the same 11 columns (sql/rrr_server/53 step 3, applied 10 Dec 2026).
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
const METABASE_URL = "https://metabaselatest-dy7gqwqrma-el.a.run.app/api/public/card/a2c3e48b-1b15-4c14-830d-5d65199d143f/query/csv?parameters=%5B%5D";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const SYNC_DAYS = 60; // Metabase's own query (RRR_JC_History_Sync.sql) pre-filters to this same window -- keep in sync.
// Upsert (not delete+insert) on the jc_history_natural_key unique constraint
// (jc_no, item_name, line_type, jc_date, hub_name, bike_id, service_type, qty, amount, technician_name, source), NULLS NOT DISTINCT.
// v25 (10 Dec 2026): reg_number is no longer in the key; it is refreshed on every upsert instead.
const CONFLICT_COLS_ARR = [
  "jc_no",
  "item_name",
  "line_type",
  "jc_date",
  "hub_name",
  "bike_id",
  "service_type",
  "qty",
  "amount",
  "technician_name",
  "source"
];
const CONFLICT_COLS = CONFLICT_COLS_ARR.join(",");
const BATCH = 300;
// The 60-day window is split into two halves, each its own invocation (pg_cron jobs 104 and 105), because one full run hit
// WORKER_RESOURCE_LIMIT (memory) on 29 Sep 2026. startOffsetDays / endOffsetDays select the half.
function getWindow(url) {
  const startOffsetDays = Number(url.searchParams.get('start_offset_days') ?? '0');
  const endOffsetDays = Number(url.searchParams.get('end_offset_days') ?? String(SYNC_DAYS));
  return {
    startOffsetDays,
    endOffsetDays
  };
}
async function writeHeartbeat(sb, status, durationMs, rowsAffected = null, errorMessage = null) {
  try {
    await sb.from('sync_heartbeats').insert({
      function_name: 'jc-history-sync',
      status,
      duration_ms: durationMs,
      rows_affected: rowsAffected,
      error_message: errorMessage,
      synced_at: new Date().toISOString()
    });
  } catch (_) {}
}
function parseLine(line) {
  const result = [];
  let cur = '';
  let inQ = false;
  for(let i = 0; i < line.length; i++){
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else inQ = !inQ;
    } else if (ch === ',' && !inQ) {
      result.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  result.push(cur);
  return result;
}
function coerce(val) {
  const v = val.trim();
  if (v === '' || v === 'null' || v === 'NULL') return null;
  const num = Number(v);
  if (!isNaN(num) && v !== '') return num;
  return v;
}
function dedupeBatch(batch) {
  const seen = new Set();
  const out = [];
  for (const row of batch){
    const key = CONFLICT_COLS_ARR.map((c)=>String(row[c])).join('\u0001');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}
// ── Caller check (item 22.7, 17 Dec 2026): verify_jwt is on (the gateway checks the signature). Allowed: the service
// role (pg_cron job 104 and 105 sends the Vault secret service_role_key), or a signed-in user of v8/maintenance.html (Sync Now) with feature maintenance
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
const PAGE_FEATURES = ['maintenance'];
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
    status: 204
  }); // preflight: no work (before 17 Dec a preflight ran a full sync)
  if (!await callerAllowed(req)) return new Response(JSON.stringify({
    error: 'forbidden'
  }), {
    status: 401,
    headers: {
      'Content-Type': 'application/json'
    }
  });
  const t0 = Date.now();
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  try {
    const url = new URL(req.url);
    const { startOffsetDays, endOffsetDays } = getWindow(url);
    // This invocation only accepts rows whose jc_date falls in [today - endOffsetDays, today - startOffsetDays).
    const now = new Date();
    const windowStart = new Date(now);
    windowStart.setDate(windowStart.getDate() - endOffsetDays);
    const windowEnd = new Date(now);
    windowEnd.setDate(windowEnd.getDate() - startOffsetDays);
    const windowStartStr = windowStart.toISOString().slice(0, 10);
    const windowEndStr = windowEnd.toISOString().slice(0, 10);
    const mbRes = await fetch(METABASE_URL);
    if (!mbRes.ok) throw new Error(`Metabase fetch failed: ${mbRes.status}`);
    if (!mbRes.body) throw new Error('No response body');
    const reader = mbRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let headers = null;
    let ci = {};
    let batch = [];
    let totalUpserted = 0;
    let totalSkipped = 0;
    let totalDeduped = 0;
    const v = (row, col)=>ci[col] !== undefined ? coerce(row[ci[col]] ?? '') : null;
    const flush = async ()=>{
      if (batch.length === 0) return;
      const deduped = dedupeBatch(batch);
      totalDeduped += batch.length - deduped.length;
      const { error } = await sb.from('jc_history').upsert(deduped, {
        onConflict: CONFLICT_COLS,
        ignoreDuplicates: false
      });
      if (error) throw new Error(`Upsert failed: ${error.message}`);
      totalUpserted += deduped.length;
      batch = [];
    };
    while(true){
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, {
        stream: true
      });
      let nl;
      while((nl = buf.indexOf('\n')) !== -1){
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const fields = parseLine(line);
        if (!headers) {
          headers = fields;
          fields.forEach((h, i)=>{
            ci[h] = i;
          });
          continue;
        }
        const jcDate = (fields[ci['jc_date']] ?? '').trim();
        // Only accept rows in THIS invocation's assigned half of the window.
        if (jcDate < windowStartStr || jcDate >= windowEndStr) {
          totalSkipped++;
          continue;
        }
        batch.push({
          jc_no: v(fields, 'jc_no'),
          bike_id: v(fields, 'bike_id'),
          reg_number: v(fields, 'reg_number'),
          bike_odo: v(fields, 'bike_odo'),
          jc_date: v(fields, 'jc_date'),
          hub_name: v(fields, 'hub_name'),
          service_type: v(fields, 'service_type'),
          billing_category: v(fields, 'billing_category'),
          line_type: v(fields, 'line_type'),
          item_name: v(fields, 'item_name'),
          qty: v(fields, 'qty'),
          amount: v(fields, 'amount'),
          technician_name: v(fields, 'technician_name'),
          source: v(fields, 'source')
        });
        if (batch.length >= BATCH) await flush();
      }
    }
    await flush();
    await writeHeartbeat(sb, 'success', Date.now() - t0, totalUpserted);
    return new Response(JSON.stringify({
      success: true,
      upserted: totalUpserted,
      skipped: totalSkipped,
      deduped: totalDeduped,
      window: [
        windowStartStr,
        windowEndStr
      ]
    }), {
      headers: {
        'Content-Type': 'application/json'
      }
    });
  } catch (err) {
    await writeHeartbeat(sb, 'error', Date.now() - t0, null, String(err));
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
