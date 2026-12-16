import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// v29 (2026-12-16, task 15 plate change): live location (live_lat/lng and rsa_ticket_locations)
// falls back to plate -> vehicle_plate_map chassis -> bike_location_cache chassis when the
// ticket's plate is not the one in the location feed (old BLRBD/NCRBD/HYDBD vs new KA plate).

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

const METABASE_URL  = "http://metabaselatest-dy7gqwqrma-el.a.run.app/api/public/card/f79c5050-213f-4a6e-962f-1369de907cdb/query/json?parameters=%5B%5D";
const SUPABASE_URL  = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY   = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const DEDUP_SECONDS = 100;

// RSA_TEAM is no longer hardcoded — loaded dynamically from rsa_vehicle_assignments

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type' };

async function writeHeartbeat(sb: any, status: string, durationMs: number, rowsAffected: number | null = null, errorMessage: string | null = null) {
  try { await sb.from('sync_heartbeats').insert({ function_name: 'rsa-ticket-sync', status, duration_ms: durationMs, rows_affected: rowsAffected, error_message: errorMessage, synced_at: new Date().toISOString() }); } catch (_) {}
}

function todayIST(): string {
  const d = new Date();
  d.setMinutes(d.getMinutes() + 330);
  return d.toISOString().slice(0, 10);
}

// Returns current IST hour (0–23)
function hourIST(): number {
  return new Date(Date.now() + 330 * 60 * 1000).getUTCHours();
}

// Off-hours: midnight–6am IST — no RSA ops, skip all cron work
const OFF_HOURS_START = 0;  // midnight IST
const OFF_HOURS_END   = 6;  // 6am IST (exclusive)

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });

  const t0 = Date.now();
  const sb = createClient(SUPABASE_URL, SERVICE_KEY);
  const now = new Date().toISOString();

  let start_date = todayIST();
  let end_date   = todayIST();
  let isScheduled = true;

  try {
    const body = await req.json().catch(() => ({}));
    if (body.start_date) { start_date = body.start_date; isScheduled = false; }
    if (body.end_date)   { end_date   = body.end_date;   isScheduled = false; }
  } catch (_) {}

  // ── Off-hours guard: skip cron runs midnight–6am IST (no ops, saves ~180 DB hits/day) ──
  if (isScheduled) {
    const h = hourIST();
    if (h >= OFF_HOURS_START && h < OFF_HOURS_END) {
      return new Response(JSON.stringify({ skipped: true, reason: 'off-hours', ist_hour: h }), {
        headers: { 'Content-Type': 'application/json', ...CORS }
      });
    }
  }

  // ── Step 0: RSA team tracking — dynamic from rsa_vehicle_assignments ──
  if (isScheduled) {
    try {
      // Load all active assignments with tech name via FK join
      const { data: assignments } = await sb
        .from('rsa_vehicle_assignments')
        .select('chassis_number, reg_number, rsa_technicians(name)')
        .eq('is_active', true);

      if (assignments && assignments.length > 0) {
        const chassisNos = assignments.map((a: any) => a.chassis_number).filter(Boolean);
        const { data: teamLocs } = await sb
          .from('bike_location_cache')
          .select('chassis_number,lat,lng')
          .in('chassis_number', chassisNos);

        const locMap: Record<string, { lat: number; lng: number }> = {};
        (teamLocs || []).forEach((loc: any) => {
          if (loc.chassis_number) locMap[loc.chassis_number] = { lat: loc.lat, lng: loc.lng };
        });

        const teamRows = assignments.map((a: any) => {
          const loc = locMap[a.chassis_number];
          if (!loc || !loc.lat || !loc.lng) return null;
          return {
            name: (a.rsa_technicians as any)?.name || 'Unknown',
            chassis: a.chassis_number,
            reg_number: a.reg_number,
            lat: loc.lat,
            lng: loc.lng,
            synced_at: now,
          };
        }).filter(Boolean);

        if (teamRows.length > 0) {
          const { error } = await sb.from('rsa_team_locations').insert(teamRows);
          if (error) console.error('Team insert error:', error.message);
          else console.log(`Team tracking: appended ${teamRows.length} rows`);
        } else {
          console.log('Team tracking: no bikes found in location cache');
        }
      } else {
        console.log('Team tracking: no active vehicle assignments found');
      }
    } catch (e) {
      console.error('Team tracking error:', String(e));
    }
  }

  // ── Step 1: Dedup check ──
  if (isScheduled) {
    try {
      const { data } = await sb.from('app_settings').select('value').eq('key','rsa_ticket_last_sync').single();
      if (data?.value) {
        const elapsed = (Date.now() - new Date(data.value).getTime()) / 1000;
        if (elapsed < DEDUP_SECONDS) {
          return new Response(JSON.stringify({ skipped: true, elapsed_seconds: Math.round(elapsed) }), { headers: { 'Content-Type': 'application/json', ...CORS } });
        }
      }
    } catch (_) {}
    try {
      await sb.from('app_settings').upsert(
        { key: 'rsa_ticket_last_sync', value: now, updated_at: now },
        { onConflict: 'key' }
      );
    } catch (_) {}
  }

  // ── Step 2: Ticket sync from Metabase ──
  try {
    console.log(`Syncing RSA tickets for ${start_date} → ${end_date}`);
    const res = await fetch(METABASE_URL);
    if (!res.ok) throw new Error(`Metabase error: ${res.status}`);
    const all = await res.json();

    const filtered = all.filter((r: any) => {
      const d = (r.Created_at_IST || '').slice(0, 10);
      return d >= start_date && d <= end_date;
    });
    console.log(`Filtered: ${filtered.length}`);

    const records = filtered
      .filter((r: any) => r.ticketNumber)
      .map((r: any) => ({
        ticket_number:          String(r.ticketNumber),
        status:                 r.status              ?? null,
        category:               r.category            ?? null,
        reg_number:             r['Reg Number']       ?? null,
        technician_name:        r['Technician Name']  ?? null,
        fault_details:          r.faultDetails        ?? null,
        created_at_ist:         r.Created_at_IST      ?? null,
        inprogress_at_ist:      r.InProgress_at_IST   ?? null,
        resolved_at_ist:        r.Resolved_at_IST     ?? null,
        tat_minutes:            r.TAT_Minutes          ?? null,
        city:                   r.city                ?? null,
        lat:                    r.Bass_Lat            ?? null,
        lng:                    r.Bass_Lng            ?? null,
        bass_location_time_ist: r.Bass_Location_Time_IST ?? null,
        customer_name:          r.customerName        ?? null,
        customer_phone:         r.customerPhone       ?? null,
        synced_at:              now,
      }));

    const openTickets = records.filter((r: any) => r.status !== 'DONE' && r.reg_number);
    const liveLocMap: Record<string, { lat: number; lng: number }> = {};

    if (openTickets.length > 0) {
      const { data: liveRows } = await sb
        .from('bike_location_cache')
        .select('reg_number,lat,lng')
        .in('reg_number', openTickets.map((r: any) => r.reg_number));
      (liveRows || []).forEach((row: any) => {
        if (row.reg_number) liveLocMap[row.reg_number] = { lat: row.lat, lng: row.lng };
      });
      // Task 15: plates not in the location feed -> the same bike's chassis via vehicle_plate_map.
      try {
        const missPlates = [...new Set(openTickets.map((r: any) => r.reg_number).filter((p: string) => !liveLocMap[p]))] as string[];
        if (missPlates.length > 0) {
          const idx = plateIndex(await plateMapRows(sb, missPlates));
          const chOf = new Map<string, string>();
          for (const p of missPlates) { const ch = idx.chassisOf(p); if (ch) chOf.set(p, ch); }
          const chassis = [...new Set(chOf.values())];
          const byCh: Record<string, { lat: number; lng: number }> = {};
          for (let i = 0; i < chassis.length; i += 200) {
            const { data: g } = await sb.from('bike_location_cache')
              .select('chassis_number,lat,lng')
              .in('chassis_number', chassis.slice(i, i + 200));
            (g || []).forEach((row: any) => { if (row.chassis_number) byCh[normPlate(row.chassis_number)] = { lat: row.lat, lng: row.lng }; });
          }
          for (const [p, ch] of chOf) { if (byCh[ch]) liveLocMap[p] = byCh[ch]; }
        }
      } catch (e) { console.error('plate map fallback error:', String(e)); }
      records.forEach((r: any) => {
        if (r.status !== 'DONE' && liveLocMap[r.reg_number]) {
          r.live_lat = liveLocMap[r.reg_number].lat;
          r.live_lng = liveLocMap[r.reg_number].lng;
        }
      });
    }

    // 2.1: Upsert on ticket_number (PK)
    const BATCH = 200;
    for (let i = 0; i < records.length; i += BATCH) {
      const { error } = await sb.from('rsa_tickets_cache')
        .upsert(records.slice(i, i + BATCH), { onConflict: 'ticket_number' });
      if (error) throw new Error(`Upsert error: ${error.message}`);
    }

    // 2.2: Backfill action_taken from ticket_events
    try {
      const doneNos = records.filter((r: any) => r.status === 'DONE').map((r: any) => r.ticket_number);
      if (doneNos.length > 0) {
        const { data: evRows } = await sb
          .from('ticket_events')
          .select('ticket_number,resolution_type')
          .in('ticket_number', doneNos)
          .eq('event_type', 'completed')
          .not('resolution_type', 'is', null)
          .order('created_at', { ascending: false });

        if (evRows && evRows.length > 0) {
          const seen = new Set<string>();
          const updates: { ticket_number: string; action_taken: string }[] = [];
          for (const ev of evRows) {
            if (!seen.has(ev.ticket_number)) {
              seen.add(ev.ticket_number);
              updates.push({ ticket_number: ev.ticket_number, action_taken: ev.resolution_type });
            }
          }
          for (const upd of updates) {
            await sb.from('rsa_tickets_cache')
              .update({ action_taken: upd.action_taken })
              .eq('ticket_number', upd.ticket_number);
          }
          console.log(`action_taken backfill: ${updates.length} rows`);
        }
      }
    } catch (e) { console.error('action_taken backfill error:', String(e)); }

    if (isScheduled && openTickets.length > 0) {
      try {
        const trailRows = openTickets
          .filter((r: any) => liveLocMap[r.reg_number])
          .map((r: any) => ({
            ticket_number: r.ticket_number, status: r.status,
            lat: liveLocMap[r.reg_number].lat, lng: liveLocMap[r.reg_number].lng,
            synced_at: now,
          }));
        if (trailRows.length > 0) {
          await sb.from('rsa_ticket_locations').insert(trailRows);
          console.log(`Ticket trail: ${trailRows.length} rows`);
        }
      } catch (e) { console.error('Ticket trail error:', String(e)); }
    }

    await writeHeartbeat(sb, 'success', Date.now() - t0, records.length);
    return new Response(JSON.stringify({ success: true, count: records.length, start_date, end_date }), {
      headers: { 'Content-Type': 'application/json', ...CORS },
    });
  } catch (err) {
    console.error('Ticket sync error:', String(err));
    await writeHeartbeat(sb, 'error', Date.now() - t0, null, String(err));
    return new Response(JSON.stringify({ success: false, error: String(err) }), {
      status: 500, headers: { 'Content-Type': 'application/json', ...CORS },
    });
  }
});
