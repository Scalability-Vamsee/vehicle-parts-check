// metabase-sync — vehicle parts check flag sync (Sheet 9)
// See full source — captured from Supabase dashboard 2026-06-11
// Steering group added (Sept 2026 v2.1 SQL) — mapped 2026-09-24.
// v2 (upsert): switched delete-all-then-insert -> upsert on bike_id (unique constraint
// added 2026-09-24) + delete-stale-after-upsert via cleanup_stale_vpcf_rows RPC.
// v3 (fast parse, 2026-09-24): fast-path CSV line parser (plain split when no quotes
// present) — fixed a CPU-time crash caused by an unnecessary char-by-char quote-tracking
// loop on a CSV that has zero quoted fields.
// v4 (2026-09-24): raised BATCH_SIZE 500->2000 to reduce upsert round-trips — this masked
// the real problem and instead hit "Memory limit exceeded" with NO batches ever starting.
// v5 (streaming, 2026-09-24): root fix — process the CSV line-by-line and upsert-as-we-go
// in fixed-size batches, never holding the full dataRows/records array in memory at once.
// Confirmed working: 8.7s, 14,253 rows, no CPU/memory errors.
// v6 (2026-09-24, REVERTED): tried adding a DIU/MCU/IoT merge (rfd_violations_cache +
// fw_pending_cache lookups) directly in this function — pushed CPU time back over budget
// (failed at batch 24/29, same failure mode as before v5's fix). v5 alone was right at the
// CPU limit, no headroom for extra per-row work. Reverted to v5's exact logic — DIU/MCU is
// being built as a SEPARATE lightweight SQL-only sync instead (no CSV parsing involved,
// much cheaper), decoupled from this fragile CSV pipeline.
// v39 (2026-09-24, INCIDENT FIX): a 13:00 UTC run got an empty/truncated CSV body back from
// Metabase (0 data rows parsed — cause unclear, likely a transient Metabase blip) but hit no
// fetch/parse error, so it fell through to cleanup_stale_vpcf_rows({seen_ids: []}) — that RPC's
// `WHERE bike_id <> ALL(seen_ids)` is true for EVERY row when seen_ids is empty, deleting all
// 14,253 rows. writeHeartbeat then reported 'success' with rows_affected:0, masking the wipe.
// Fixed by treating zero parsed rows as a hard failure — never calls the cleanup RPC and never
// reports 'success' when totalUpserted === 0. A genuinely empty fleet is not a real scenario;
// zero rows always means something went wrong upstream.
// v41 (2026-12-17, PM4 fix): every hourly run since the card grew to one row per bike
// (15,747 bikes, 74 columns) hit the 2 s CPU limit after 24 to 25 of 32 batches (logs
// 16 Dec "CPU Time exceeded"), so the last ~3,000 to 3,700 bikes were never refreshed and
// no heartbeat was written (none since 28 Sep). Cause: each row went out as a JSON object
// with 101 keys, 52.7 MB of JSON per run. Now the column list is sent once and each row as
// an array of values to the RPC vpcf_upsert_rows (migration 20261217000001; same upsert on
// bike_id, only the columns sent are updated, so DIU / IoT glue / MCU columns stay
// untouched). Row logic (buildRecord) is unchanged. Also: failure heartbeats use 'failure'
// (sync_heartbeats only accepts success / failure; 'error' was silently rejected), a leading
// byte-order mark is stripped, a duplicate bike_id in the card is skipped (counted in the
// heartbeat note), one retry when the Metabase fetch fails within 60 s, HTTPS card URL,
// and columns the card no longer carries are not sent (they were null in every row).
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const METABASE_URL =
  "https://metabaselatest-dy7gqwqrma-el.a.run.app/api/public/card/0d3d2aec-25c0-4ef7-bffa-38b2575fd496/query/csv?parameters=%5B%5D";

const SUPABASE_URL         = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

function parseCSVLineQuoted(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { current += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim()); current = "";
    } else { current += ch; }
  }
  result.push(current.trim());
  return result;
}

function parseCSVLine(line: string): string[] {
  if (line.indexOf('"') === -1) {
    return line.split(',').map(s => s.trim());
  }
  return parseCSVLineQuoted(line);
}

function coerce(val: string): string | number | null {
  if (val === "" || val === "null" || val === "NULL") return null;
  const num = Number(val);
  if (!isNaN(num) && val !== "") return num;
  return val;
}

function rank(s: string | null): number {
  if (s === "Overdue")  return 1;
  if (s === "Due Soon") return 2;
  if (s === "OK")       return 3;
  return 4;
}

const BATCH_SIZE = 500;
// Columns computed in buildRecord (not read straight from a card column of the same name).
const DERIVED = new Set(["brake_status", "brake_km_since", "brake_km_remaining", "last_brake_replaced_date",
  "last_brake_replaced_hub", "overall_urgency", "check_required"]);

async function writeHeartbeat(sb: any, status: string, durationMs: number, rowsAffected: number | null = null, errorMessage: string | null = null) {
  try {
    const { error } = await sb.from('sync_heartbeats').insert({ function_name: 'metabase-sync', status, duration_ms: durationMs, rows_affected: rowsAffected, error_message: errorMessage, synced_at: new Date().toISOString() });
    if (error) console.error(`[metabase-sync] heartbeat write failed: ${error.message}`);
  } catch (e) { console.error(`[metabase-sync] heartbeat write threw: ${e}`); }
}

async function upsertBatch(supabase: any, cols: string[], rows: unknown[][], batchNum: number, attempt = 1): Promise<number> {
  const { data, error } = await supabase.rpc("vpcf_upsert_rows", { p_cols: cols, p_rows: rows });
  if (!error) { console.log(`Batch ${batchNum} OK (${rows.length} rows)`); return Number(data ?? rows.length); }
  if (attempt > 3) throw new Error(`Batch ${batchNum} failed after 3 attempts: ${error.message}`);
  await new Promise(r => setTimeout(r, 1000 * attempt));
  return upsertBatch(supabase, cols, rows, batchNum, attempt + 1);
}

async function fetchCard(t0: number): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const mbRes = await fetch(METABASE_URL);
      if (!mbRes.ok) throw new Error(`Metabase fetch failed: ${mbRes.status} ${mbRes.statusText}`);
      return (await mbRes.text()).replace(/^\uFEFF/, "");
    } catch (e) {
      // One retry, only when the first try failed fast (a slow card would not finish twice in time).
      if (attempt >= 2 || Date.now() - t0 > 60000) throw e;
      console.error(`[metabase-sync] fetch attempt ${attempt} failed, retrying: ${e}`);
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

function buildRecord(row: string[], ci: Record<string, number>): any {
  const v = (col: string): string | number | null =>
    ci[col] !== undefined ? coerce(row[ci[col]]) : null;

  const fbs  = v("front_brake_status")         as string | null;
  const rbs  = v("rear_brake_status")          as string | null;
  const ts   = v("tyre_status")                as string | null;
  const frcs = v("fr_brake_cable_status")      as string | null;
  const rrcs = v("rr_brake_cable_status")      as string | null;
  const bss  = v("brake_shoe_spring_status")   as string | null;
  const cos  = v("cone_set_status")            as string | null;
  const frds = v("fr_brake_disc_status")       as string | null;
  const rrds = v("rr_brake_disc_status")       as string | null;
  const bos  = v("brake_oil_status")           as string | null;
  const frwb = v("fr_wheel_bearing_status")    as string | null;
  const rrwb = v("rr_wheel_bearing_status")    as string | null;
  const sss  = v("side_stand_spring_status")   as string | null;
  const mss  = v("main_stand_spring_status")   as string | null;
  const fts  = v("front_tyre_status")          as string | null;
  const rts  = v("rear_tyre_status")           as string | null;
  const stgs = v("steering_status")            as string | null;

  let brake_status: string | null = null;
  let brake_km_since: unknown = null, brake_km_remaining: unknown = null;
  let last_brake_replaced_date: unknown = null, last_brake_replaced_hub: unknown = null;
  if (rank(fbs) <= rank(rbs)) {
    brake_status = fbs; brake_km_since = v("front_brake_km_since");
    brake_km_remaining = v("front_brake_km_remaining");
    last_brake_replaced_date = v("last_front_brake_replaced_date");
    last_brake_replaced_hub = v("last_front_brake_replaced_hub");
  } else {
    brake_status = rbs; brake_km_since = v("rear_brake_km_since");
    brake_km_remaining = v("rear_brake_km_remaining");
    last_brake_replaced_date = v("last_rear_brake_replaced_date");
    last_brake_replaced_hub = v("last_rear_brake_replaced_hub");
  }
  const allStatuses = [fbs, rbs, (fts||ts), (rts||ts), cos, frds, rrds, frwb, rrwb, sss, stgs].filter(Boolean);
  return {
    bike_id: v("bike_id"), reg_number: v("reg_number"),
    dms_bike_model_id: v("dms_bike_model_id"),
    estimated_current_odo: v("estimated_current_odo"),
    last_jc_odo: v("last_jc_odo"), days_since_last_jc: v("days_since_last_jc"),
    front_brake_status: fbs, front_brake_km_since: v("front_brake_km_since"),
    front_brake_km_remaining: v("front_brake_km_remaining"),
    last_front_brake_replaced_date: v("last_front_brake_replaced_date"),
    last_front_brake_replaced_hub: v("last_front_brake_replaced_hub"),
    rear_brake_status: rbs, rear_brake_km_since: v("rear_brake_km_since"),
    rear_brake_km_remaining: v("rear_brake_km_remaining"),
    last_rear_brake_replaced_date: v("last_rear_brake_replaced_date"),
    last_rear_brake_replaced_hub: v("last_rear_brake_replaced_hub"),
    brake_status, brake_km_since, brake_km_remaining,
    last_brake_replaced_date, last_brake_replaced_hub,
    tyre_status: ts, tyre_km_since: v("tyre_km_since"),
    tyre_km_remaining: v("tyre_km_remaining"),
    last_tyre_replaced_date: v("last_tyre_replaced_date"),
    last_tyre_replaced_hub: v("last_tyre_replaced_hub"),
    front_tyre_status: fts, front_tyre_km_since: v("front_tyre_km_since"),
    front_tyre_km_remaining: v("front_tyre_km_remaining"),
    last_front_tyre_replaced_date: v("last_front_tyre_replaced_date"),
    last_front_tyre_replaced_hub: v("last_front_tyre_replaced_hub"),
    rear_tyre_status: rts, rear_tyre_km_since: v("rear_tyre_km_since"),
    rear_tyre_km_remaining: v("rear_tyre_km_remaining"),
    last_rear_tyre_replaced_date: v("last_rear_tyre_replaced_date"),
    last_rear_tyre_replaced_hub: v("last_rear_tyre_replaced_hub"),
    fr_brake_cable_status: frcs, fr_brake_cable_km_since: v("fr_brake_cable_km_since"),
    fr_brake_cable_km_remaining: v("fr_brake_cable_km_remaining"),
    last_fr_brake_cable_replaced_date: v("last_fr_brake_cable_replaced_date"),
    last_fr_brake_cable_replaced_hub: v("last_fr_brake_cable_replaced_hub"),
    rr_brake_cable_status: rrcs, rr_brake_cable_km_since: v("rr_brake_cable_km_since"),
    rr_brake_cable_km_remaining: v("rr_brake_cable_km_remaining"),
    last_rr_brake_cable_replaced_date: v("last_rr_brake_cable_replaced_date"),
    last_rr_brake_cable_replaced_hub: v("last_rr_brake_cable_replaced_hub"),
    brake_shoe_spring_status: bss, brake_shoe_spring_km_since: v("brake_shoe_spring_km_since"),
    brake_shoe_spring_km_remaining: v("brake_shoe_spring_km_remaining"),
    last_brake_shoe_spring_replaced_date: v("last_brake_shoe_spring_replaced_date"),
    last_brake_shoe_spring_replaced_hub: v("last_brake_shoe_spring_replaced_hub"),
    cone_set_status: cos, cone_set_km_since: v("cone_set_km_since"),
    cone_set_km_remaining: v("cone_set_km_remaining"),
    last_cone_set_replaced_date: v("last_cone_set_replaced_date"),
    last_cone_set_replaced_hub: v("last_cone_set_replaced_hub"),
    fr_brake_disc_status: frds, fr_brake_disc_km_since: v("fr_brake_disc_km_since"),
    fr_brake_disc_km_remaining: v("fr_brake_disc_km_remaining"),
    last_fr_brake_disc_replaced_date: v("last_fr_brake_disc_replaced_date"),
    last_fr_brake_disc_replaced_hub: v("last_fr_brake_disc_replaced_hub"),
    rr_brake_disc_status: rrds, rr_brake_disc_km_since: v("rr_brake_disc_km_since"),
    rr_brake_disc_km_remaining: v("rr_brake_disc_km_remaining"),
    last_rr_brake_disc_replaced_date: v("last_rr_brake_disc_replaced_date"),
    last_rr_brake_disc_replaced_hub: v("last_rr_brake_disc_replaced_hub"),
    brake_oil_status: bos, brake_oil_km_since: v("brake_oil_km_since"),
    brake_oil_km_remaining: v("brake_oil_km_remaining"),
    last_brake_oil_replaced_date: v("last_brake_oil_replaced_date"),
    last_brake_oil_replaced_hub: v("last_brake_oil_replaced_hub"),
    fr_wheel_bearing_status: frwb, fr_wheel_bearing_km_since: v("fr_wheel_bearing_km_since"),
    fr_wheel_bearing_km_remaining: v("fr_wheel_bearing_km_remaining"),
    last_fr_wheel_bearing_replaced_date: v("last_fr_wheel_bearing_replaced_date"),
    last_fr_wheel_bearing_replaced_hub: v("last_fr_wheel_bearing_replaced_hub"),
    rr_wheel_bearing_status: rrwb, rr_wheel_bearing_km_since: v("rr_wheel_bearing_km_since"),
    rr_wheel_bearing_km_remaining: v("rr_wheel_bearing_km_remaining"),
    last_rr_wheel_bearing_replaced_date: v("last_rr_wheel_bearing_replaced_date"),
    last_rr_wheel_bearing_replaced_hub: v("last_rr_wheel_bearing_replaced_hub"),
    side_stand_spring_status: sss, side_stand_spring_km_since: v("side_stand_spring_km_since"),
    side_stand_spring_km_remaining: v("side_stand_spring_km_remaining"),
    last_side_stand_spring_replaced_date: v("last_side_stand_spring_replaced_date"),
    last_side_stand_spring_replaced_hub: v("last_side_stand_spring_replaced_hub"),
    main_stand_spring_status: mss, main_stand_spring_km_since: v("main_stand_spring_km_since"),
    main_stand_spring_km_remaining: v("main_stand_spring_km_remaining"),
    last_main_stand_spring_replaced_date: v("last_main_stand_spring_replaced_date"),
    last_main_stand_spring_replaced_hub: v("last_main_stand_spring_replaced_hub"),
    steering_status: stgs, steering_km_since: v("steering_km_since"),
    steering_km_remaining: v("steering_km_remaining"),
    last_steering_replaced_date: v("last_steering_replaced_date"),
    last_steering_replaced_hub: v("last_steering_replaced_hub"),
    overall_urgency: Math.min(...allStatuses.map(rank)),
    check_required: allStatuses.some(s => s === "Overdue" || s === "Due Soon"),
    current_status: v("current_status"),
    deployed_hub: v("deployed_hub"),
    last_service_hub: v("last_service_hub"),
  };
}

Deno.serve(async (_req: Request) => {
  const t0 = Date.now();
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  try {
    const csvText = await fetchCard(t0);
    const lines = csvText.split("\n");

    let ci: Record<string, number> | null = null;
    let cols: string[] | null = null;
    let batch: unknown[][] = [];
    let batchNum = 0;
    let totalUpserted = 0;
    let duplicates = 0;
    const seenBikeIds: (string | number)[] = [];
    const seen = new Set<string | number>();

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      if (!ci) {
        // header row
        const headers = parseCSVLine(line);
        ci = {};
        headers.forEach((h, i) => { (ci as Record<string, number>)[h] = i; });
        continue;
      }

      const row = parseCSVLine(line);
      const rec = buildRecord(row, ci);
      if (rec.bike_id == null) continue;
      if (seen.has(rec.bike_id)) { duplicates++; continue; } // keep the first (card is ordered most urgent first)
      seen.add(rec.bike_id);
      seenBikeIds.push(rec.bike_id);
      // Send only columns the card carries plus the derived ones. Columns the card dropped
      // (brake cable, shoe spring, oil, main stand spring: null in every row on 17 Dec)
      // are left out; they come back automatically if the card adds them again.
      if (!cols) cols = Object.keys(rec).filter(k => DERIVED.has(k) || (ci as Record<string, number>)[k] !== undefined);
      batch.push(cols.map(k => rec[k]));

      if (batch.length >= BATCH_SIZE) {
        batchNum++;
        totalUpserted += await upsertBatch(supabase, cols, batch, batchNum);
        batch = []; // release for GC before reading further lines
      }
    }
    if (batch.length > 0 && cols) {
      batchNum++;
      totalUpserted += await upsertBatch(supabase, cols, batch, batchNum);
    }
    if (!ci) throw new Error("No header row found in CSV");

    // INCIDENT FIX (v39, 2026-09-24): zero rows parsed from Metabase is never a legitimate
    // "the fleet is empty" state — it means the fetch returned a header-only/truncated CSV.
    // Previously this fell through to cleanup_stale_vpcf_rows({seen_ids: []}), whose
    // `WHERE bike_id <> ALL(seen_ids)` is vacuously true for every row when the array is
    // empty — wiping the entire table while still reporting 'success'. Hard-fail instead,
    // before the cleanup RPC ever runs, so a bad Metabase response can never delete data.
    if (totalUpserted === 0 || seenBikeIds.length === 0) {
      throw new Error(`Refusing to run cleanup: parsed 0 rows from Metabase CSV (possible empty/truncated response). CSV length was ${csvText.length} chars.`);
    }

    // Remove bikes no longer present in this sync's CSV (decommissioned/filtered out) —
    // safe to run only after every upsert batch above has succeeded, AND only after
    // confirming we actually saw a non-trivial number of bikes this run (guard above).
    // Uses an RPC with a bigint[] parameter (sent in the POST body, not a URL query
    // string) to avoid any URL-length limit from a large NOT IN(...) filter.
    const { data: staleRemoved, error: staleErr } = await supabase.rpc('cleanup_stale_vpcf_rows', { seen_ids: seenBikeIds });
    if (staleErr) console.error(`[metabase-sync] stale-row cleanup warning: ${staleErr.message}`);

    await writeHeartbeat(supabase, 'success', Date.now() - t0, totalUpserted,
      `card rows ${seenBikeIds.length + duplicates}; duplicates skipped ${duplicates}; stale removed ${staleRemoved ?? 0}${staleErr ? '; stale cleanup warning: ' + staleErr.message : ''}`);
    return new Response(JSON.stringify({ success: true, count: totalUpserted, duplicates, stale_removed: staleRemoved ?? 0 }), { headers: { "Content-Type": "application/json" } });
  } catch (err) {
    await writeHeartbeat(supabase, 'failure', Date.now() - t0, null, String(err).slice(0, 500));
    return new Response(JSON.stringify({ success: false, error: String(err) }), { status: 500, headers: { "Content-Type": "application/json" } });
  }
});
