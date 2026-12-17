import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
// bike-location-sync: Metabase card 18f2864d (bike GPS, about 15,700 bikes) -> public.bike_location_cache (upsert on chassis_number).
// Callers: pg_cron job 39 (every 5 min, Vault secret service_role_key) and v8/fw-map.html (signed-in user, feature fw-map).
//
// v14 (17 Dec 2026, item 22.11 + 22.7, Claude helper F2; Vamsee: "Add all QC pending to task list and go ahead"):
//   * Cause of the failures since 3 Dec: the card returns 6 test vehicles (reg test, test1, test3, test4, test6, testtttt;
//     hub "Indore test 1") with no chassis number. chassis_number is NOT NULL and the upsert key, so the batch that held one
//     failed ("null value in column chassis_number"). Rows without a chassis number are now skipped and counted.
//   * app_settings.bike_location_last_sync is stamped only after every batch is written (was stamped before the fetch, so it
//     looked fresh after a failure). It is also the 55 s guard against double runs, so a failed run no longer blocks a retry.
//   * Caller check: verify_jwt is on (the gateway checks the signature); the token's role must be service_role, or a
//     signed-in user with feature fw-map (or a superadmin) through public.user_has_feature. The public anon key gets 401.
//   * OPTIONS (browser preflight) is answered with CORS headers and does no work (before, every preflight from fw-map.html ran
//     a full sync without any token).
//   * https card URL, one retry of the card fetch, a time budget (stops and writes a failure heartbeat before the 150 s limit),
//     batches of 1000, duplicate chassis numbers kept once.
const METABASE_URL = "https://metabaselatest-dy7gqwqrma-el.a.run.app/api/public/card/18f2864d-eab9-44f9-806c-edd1542dee88/query/json?parameters=%5B%5D";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const DEDUP_SECONDS = 55;
const BATCH = 1000;
const BUDGET_MS = 120_000; // stop before the 150 s wall clock limit so the failure heartbeat is written
const FETCH_TIMEOUT_MS = 60_000;
const PAGE_FEATURES = ["fw-map"];
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ── Caller check (item 22.7) ──
function tokenClaims(req: Request): Record<string, any> | null {
  const h = req.headers.get("Authorization") ?? "";
  const tok = h.startsWith("Bearer ") ? h.slice(7) : "";
  const part = tok.split(".")[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (part.length % 4)) % 4);
    return JSON.parse(atob(b64));
  } catch {
    return null;
  }
}
async function callerAllowed(req: Request): Promise<boolean> {
  const c = tokenClaims(req);
  if (!c) return false;
  if (c.role === "service_role") return true;
  if (c.role !== "authenticated" || !c.sub) return false;
  const asUser = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: req.headers.get("Authorization")! } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await asUser.rpc("user_has_feature", { p_keys: PAGE_FEATURES });
  return !error && data === true;
}

async function writeHeartbeat(sb: any, status: string, durationMs: number, rowsAffected: number | null = null, errorMessage: string | null = null) {
  try {
    await sb.from("sync_heartbeats").insert({
      function_name: "bike-location-sync",
      status,
      duration_ms: durationMs,
      rows_affected: rowsAffected,
      error_message: errorMessage ? errorMessage.slice(0, 500) : null,
      synced_at: new Date().toISOString(),
    });
  } catch (_) {}
}

async function fetchCard(): Promise<any[]> {
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(METABASE_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`Metabase error: ${res.status}`);
      const rows = await res.json();
      if (!Array.isArray(rows)) throw new Error(`Metabase returned a non-array body: ${JSON.stringify(rows).slice(0, 200)}`);
      return rows;
    } catch (e) {
      lastErr = e;
      if (attempt === 1) await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw lastErr;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!(await callerAllowed(req))) return json({ error: "forbidden" }, 401);
  const t0 = Date.now();
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  try {
    const { data } = await sb.from("app_settings").select("value").eq("key", "bike_location_last_sync").single();
    if (data?.value) {
      const elapsed = (Date.now() - new Date(data.value).getTime()) / 1000;
      if (elapsed < DEDUP_SECONDS) {
        console.log(`Skipping sync — last success ${Math.round(elapsed)}s ago`);
        return json({ skipped: true, elapsed_seconds: Math.round(elapsed) });
      }
    }
  } catch (_) {}
  try {
    const rows = await fetchCard();
    const now = new Date().toISOString();
    let noChassis = 0, dupChassis = 0;
    const byChassis = new Map<string, any>();
    for (const r of rows) {
      const hasBaas = r.baas_lat != null && r.baas_lng != null;
      const hasIcar = r.intellicar_lat != null && r.intellicar_lng != null;
      if (!hasBaas && !hasIcar) continue;
      const chassis = r.chassis_number == null ? "" : String(r.chassis_number).trim();
      if (!chassis) { noChassis++; continue; }
      const baasLat = r.baas_lat != null ? parseFloat(r.baas_lat) : null;
      const baasLng = r.baas_lng != null ? parseFloat(r.baas_lng) : null;
      const icarLat = r.intellicar_lat != null ? parseFloat(r.intellicar_lat) : null;
      const icarLng = r.intellicar_lng != null ? parseFloat(r.intellicar_lng) : null;
      const baasTs = r.baas_location_time ? new Date(r.baas_location_time).getTime() : 0;
      const icarTs = r.intellicar_location_time ? new Date(r.intellicar_location_time).getTime() : 0;
      // Use whichever source has the most recent timestamp
      const useIntellicar = icarTs > baasTs && icarLat != null && icarLng != null;
      const rec = {
        chassis_number: chassis,
        reg_number: r.reg_number || null,
        // Resolved best coords — read by RSA Warroom + FW Map
        lat: useIntellicar ? icarLat : baasLat,
        lng: useIntellicar ? icarLng : baasLng,
        baas_lat: baasLat,
        baas_lng: baasLng,
        baas_location_time: r.baas_location_time || null,
        intellicar_lat: icarLat,
        intellicar_lng: icarLng,
        intellicar_location_time: r.intellicar_location_time || null,
        best_source: useIntellicar ? "intellicar" : "baas",
        current_soc: r.current_soc != null ? parseFloat(r.current_soc) : null,
        vehicle_status: r.vehicle_status || null,
        synced_at: now,
        _ts: Math.max(baasTs, icarTs),
      };
      const prev = byChassis.get(chassis);
      if (prev) { dupChassis++; if (prev._ts >= rec._ts) continue; }
      byChassis.set(chassis, rec);
    }
    const records = [...byChassis.values()].map(({ _ts, ...rest }) => rest);
    console.log(`Rows fetched: ${rows.length}; to upsert: ${records.length}; skipped without chassis: ${noChassis}; duplicate chassis: ${dupChassis}`);
    if (records.length < 1000) throw new Error(`Card gave only ${records.length} bikes with a location; not touching bike_location_cache`);
    for (let i = 0; i < records.length; i += BATCH) {
      if (Date.now() - t0 > BUDGET_MS) throw new Error(`Time budget reached after ${i} of ${records.length} rows`);
      const { error } = await sb.from("bike_location_cache").upsert(records.slice(i, i + BATCH), { onConflict: "chassis_number" });
      if (error) throw new Error(`Upsert failed at batch ${i}: ${error.message}`);
    }
    const stamp = new Date().toISOString();
    await sb.from("app_settings").upsert({ key: "bike_location_last_sync", value: stamp, updated_at: stamp }, { onConflict: "key" });
    await writeHeartbeat(sb, "success", Date.now() - t0, records.length, noChassis ? `skipped ${noChassis} card rows without chassis_number` : null);
    return json({ success: true, count: records.length, skipped_no_chassis: noChassis, duplicate_chassis: dupChassis, ms: Date.now() - t0 });
  } catch (err) {
    console.error("Error:", String(err));
    await writeHeartbeat(sb, "failure", Date.now() - t0, null, String(err));
    return json({ success: false, error: String(err) }, 500);
  }
});
