import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// v17 (2026-12-16, task 15 plate change): rows are de-duplicated per vehicle, not per plate text:
// the same bike listed under its old and new plate (vehicle_plate_map) keeps only the row with the
// latest OOS Since. If the map lookup fails, de-duplication falls back to the normalised plate.

// ── Task 15 (16 Dec 2026): old and new plates of one bike count as one vehicle ──
// vehicle_plate_map (Supabase SQL 63, refreshed daily 06:40 IST) lists every plate a bike has
// carried (BLRBD / NCRBD / HYDBD -> KA05AT / KA05AS), normalised to upper-case letters and digits,
// with its chassis and bike_id. These lookups never throw: on an error they return nothing and
// the caller keeps its plate-only result.
type PlateRow = { vehicle_key: string; chassis_number: string | null; bike_id: number | null; reg_number: string }
const normPlate = (s: unknown): string => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')

async function plateMapRows(sb: any, plates: unknown[], bikeIds: unknown[] = [], withSiblings = false): Promise<PlateRow[]> {
  const COLS = 'vehicle_key,chassis_number,bike_id,reg_number'
  const out = new Map<string, PlateRow>()
  const add = (rows: any[] | null) => { for (const r of rows ?? []) out.set(`${r.vehicle_key}|${r.reg_number}`, r as PlateRow) }
  try {
    const ps = [...new Set(plates.map(normPlate).filter(p => p.length >= 4))]
    const bs = [...new Set(bikeIds.map(Number).filter(n => Number.isFinite(n) && n > 0))]
    for (let i = 0; i < ps.length; i += 300) {
      const { data, error } = await sb.from('vehicle_plate_map').select(COLS).in('reg_number', ps.slice(i, i + 300))
      if (error) throw error
      add(data)
    }
    for (let i = 0; i < bs.length; i += 300) {
      const { data, error } = await sb.from('vehicle_plate_map').select(COLS).in('bike_id', bs.slice(i, i + 300))
      if (error) throw error
      add(data)
    }
    if (withSiblings) {
      const keys = [...new Set([...out.values()].map(r => r.vehicle_key))]
      for (let i = 0; i < keys.length; i += 200) {
        const { data, error } = await sb.from('vehicle_plate_map').select(COLS).in('vehicle_key', keys.slice(i, i + 200))
        if (error) throw error
        add(data)
      }
    }
  } catch (e) {
    console.error('vehicle_plate_map lookup failed; plate-only matching:', (e as any)?.message ?? e)
    return []
  }
  return [...out.values()]
}

// Lookups by bike_id (preferred) or plate. A plate or bike_id that points to two vehicles is
// left out rather than guessed.
function plateIndex(rows: PlateRow[]) {
  const byPlate = new Map<string, PlateRow | null>()
  const byBike = new Map<number, PlateRow | null>()
  const chassisOfKey = new Map<string, string>()
  const platesOfKey = new Map<string, Set<string>>()
  const put = <K>(m: Map<K, PlateRow | null>, k: K, r: PlateRow) => {
    const o = m.get(k)
    m.set(k, o === undefined || (o && o.vehicle_key === r.vehicle_key) ? r : null)
  }
  for (const r of rows) {
    put(byPlate, r.reg_number, r)
    if (r.bike_id != null) put(byBike, Number(r.bike_id), r)
    if (r.chassis_number) chassisOfKey.set(r.vehicle_key, normPlate(r.chassis_number))
    if (!platesOfKey.has(r.vehicle_key)) platesOfKey.set(r.vehicle_key, new Set())
    platesOfKey.get(r.vehicle_key)!.add(r.reg_number)
  }
  const keyOf = (plate: unknown, bikeId?: unknown): string | null => {
    const b = bikeId != null && bikeId !== '' ? byBike.get(Number(bikeId)) : undefined
    if (b) return b.vehicle_key
    return byPlate.get(normPlate(plate))?.vehicle_key ?? null
  }
  return {
    keyOf,
    chassisOf: (plate: unknown, bikeId?: unknown): string | null => {
      const k = keyOf(plate, bikeId)
      return k ? chassisOfKey.get(k) ?? null : null
    },
    platesOf: (key: string | null): Set<string> => (key ? platesOfKey.get(key) : undefined) ?? new Set(),
  }
}
// ── end task 15 helper ──

async function writeHeartbeat(
  sb: ReturnType<typeof createClient>,
  status: string,
  durationMs: number,
  rows: number | null = null,
  errorMessage: string | null = null
) {
  try {
    await sb.from("sync_heartbeats").insert({
      function_name: "OOS_QUEUE",
      status,
      duration_ms: durationMs,
      rows_affected: rows,
      error_message: errorMessage,
      synced_at: new Date().toISOString(),
    });
  } catch (_) {}
}

const METABASE_URL =
  "https://metabaselatest-dy7gqwqrma-el.a.run.app/api/public/card/13db90ad-9379-45d5-82ed-fbfd204dc9f7/query/csv?parameters=%5B%5D";

const SUPABASE_URL         = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

function parseCSVLine(line: string): string[] {
  const result: string[] = []; let current = ""; let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { if (inQuotes && line[i + 1] === '"') { current += '"'; i++; } else inQuotes = !inQuotes; }
    else if (ch === "," && !inQuotes) { result.push(current.trim()); current = ""; }
    else { current += ch; }
  }
  result.push(current.trim()); return result;
}

function coerce(val: string): string | number | boolean | null {
  if (val === "" || val === "null" || val === "NULL") return null;
  if (val === "true" || val === "t") return true;
  if (val === "false" || val === "f") return false;
  const num = Number(val);
  if (!isNaN(num) && val !== "") return num;
  return val;
}

Deno.serve(async (_req: Request) => {
  const t0 = Date.now();
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  try {
    const mbRes = await fetch(METABASE_URL);
    if (!mbRes.ok) throw new Error(`Metabase fetch failed: ${mbRes.status}`);
    const csvText = await mbRes.text();
    const lines = csvText.split("\n").filter(l => l.trim().length > 0);
    if (lines.length < 2) throw new Error("No data rows in CSV");
    const headers = parseCSVLine(lines[0]);
    const ci: Record<string, number> = {};
    headers.forEach((h, i) => { ci[h] = i; });
    const v = (row: string[], col: string) => ci[col] !== undefined ? coerce(row[ci[col]]) : null;
    const vInt = (row: string[], col: string): number | null => { const val = v(row, col); if (val === null) return null; const n = Number(val); return isNaN(n) ? null : Math.round(n); };

    const records = lines.slice(1).map((line) => {
      const row = parseCSVLine(line);
      return {
        hub: v(row, "Hub"), queue_position: vInt(row, "Queue Position"), reg_number: v(row, "Vehicle"),
        dms_jc_id: v(row, "JC ID"), oos_since: v(row, "OOS Since"), days_in_oos: v(row, "Days in OOS"),
        labour_items: v(row, "Planned Work"), has_parts: v(row, "Parts Needed"),
        labour_mins: vInt(row, "Est. Time (mins)"), estimated_mins: vInt(row, "Est. Time (mins)"),
        cumulative_mins: vInt(row, "Cumulative Mins"), synced_at: new Date().toISOString(), parts_items: null as string | null,
      };
    });

    const supabase = sb;
    const jcIds = records.map(r => r.dms_jc_id).filter(Boolean) as string[];
    if (jcIds.length > 0) {
      const { data: partsRows } = await supabase.from("jc_history").select("jc_no, item_name").in("jc_no", jcIds).eq("line_type", "Part").not("item_name", "is", null);
      if (partsRows && partsRows.length > 0) {
        const partsMap: Record<string, Set<string>> = {};
        for (const row of partsRows) { if (!partsMap[row.jc_no]) partsMap[row.jc_no] = new Set(); partsMap[row.jc_no].add(row.item_name); }
        for (const rec of records) { const jcId = rec.dms_jc_id as string | null; if (jcId && partsMap[jcId]) rec.parts_items = [...partsMap[jcId]].sort().join(", "); }
      }
    }

    const plateIdx = plateIndex(await plateMapRows(sb, records.map(r => r.reg_number)));
    const byVehicle: Record<string, typeof records[0]> = {};
    for (const r of records) {
      const plate = normPlate(r.reg_number);
      const key = plate ? (plateIdx.keyOf(plate) ?? plate) : '';
      if (!key) continue;
      const existing = byVehicle[key];
      if (!existing) { byVehicle[key] = r; continue; }
      const existingDate = existing.oos_since ? new Date(String(existing.oos_since)).getTime() : 0;
      const newDate = r.oos_since ? new Date(String(r.oos_since)).getTime() : 0;
      if (newDate > existingDate) byVehicle[key] = r;
    }
    const noKey = records.filter(r => !r.reg_number);
    const deduped = [...Object.values(byVehicle), ...noKey];

    await supabase.from("oos_work_queue").delete().neq("id", 0);
    const { error: insError } = await supabase.from("oos_work_queue").insert(deduped);
    if (insError) throw new Error(`Insert failed: ${insError.message}`);

    await writeHeartbeat(sb, "success", Date.now() - t0, deduped.length);
    return new Response(JSON.stringify({ success: true, count: deduped.length, raw: records.length }), { headers: { "Content-Type": "application/json" } });
  } catch (err) {
    await writeHeartbeat(sb, "failure", Date.now() - t0, null, String(err));
    return new Response(JSON.stringify({ success: false, error: String(err) }), { status: 500, headers: { "Content-Type": "application/json" } });
  }
});
