// v30 (17 Dec 2026, item 22.7, Claude helper F2; Vamsee: "Add all QC pending to task list and go ahead"): verify_jwt on
//   and a caller check: service role (cron 17, Vault secret service_role_key) or signed-in user with feature rsa-warroom/rsa-admin or superadmin. Sync logic unchanged from the live v29.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
const normPlate = (s)=>String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
async function plateMapRows(sb, plates, bikeIds = [], withSiblings = false) {
  const COLS = 'vehicle_key,chassis_number,bike_id,reg_number';
  const out = new Map();
  const add = (rows)=>{
    for (const r of rows ?? [])out.set(`${r.vehicle_key}|${r.reg_number}`, r);
  };
  try {
    const ps = [
      ...new Set(plates.map(normPlate).filter((p)=>p.length >= 4))
    ];
    const bs = [
      ...new Set(bikeIds.map(Number).filter((n)=>Number.isFinite(n) && n > 0))
    ];
    for(let i = 0; i < ps.length; i += 300){
      const { data, error } = await sb.from('vehicle_plate_map').select(COLS).in('reg_number', ps.slice(i, i + 300));
      if (error) throw error;
      add(data);
    }
    for(let i = 0; i < bs.length; i += 300){
      const { data, error } = await sb.from('vehicle_plate_map').select(COLS).in('bike_id', bs.slice(i, i + 300));
      if (error) throw error;
      add(data);
    }
    if (withSiblings) {
      const keys = [
        ...new Set([
          ...out.values()
        ].map((r)=>r.vehicle_key))
      ];
      for(let i = 0; i < keys.length; i += 200){
        const { data, error } = await sb.from('vehicle_plate_map').select(COLS).in('vehicle_key', keys.slice(i, i + 200));
        if (error) throw error;
        add(data);
      }
    }
  } catch (e) {
    console.error('vehicle_plate_map lookup failed; plate-only matching:', e?.message ?? e);
    return [];
  }
  return [
    ...out.values()
  ];
}
// Lookups by bike_id (preferred) or plate. A plate or bike_id that points to two vehicles is
// left out rather than guessed.
function plateIndex(rows) {
  const byPlate = new Map();
  const byBike = new Map();
  const chassisOfKey = new Map();
  const platesOfKey = new Map();
  const put = (m, k, r)=>{
    const o = m.get(k);
    m.set(k, o === undefined || o && o.vehicle_key === r.vehicle_key ? r : null);
  };
  for (const r of rows){
    put(byPlate, r.reg_number, r);
    if (r.bike_id != null) put(byBike, Number(r.bike_id), r);
    if (r.chassis_number) chassisOfKey.set(r.vehicle_key, normPlate(r.chassis_number));
    if (!platesOfKey.has(r.vehicle_key)) platesOfKey.set(r.vehicle_key, new Set());
    platesOfKey.get(r.vehicle_key).add(r.reg_number);
  }
  const keyOf = (plate, bikeId)=>{
    const b = bikeId != null && bikeId !== '' ? byBike.get(Number(bikeId)) : undefined;
    if (b) return b.vehicle_key;
    return byPlate.get(normPlate(plate))?.vehicle_key ?? null;
  };
  return {
    keyOf,
    chassisOf: (plate, bikeId)=>{
      const k = keyOf(plate, bikeId);
      return k ? chassisOfKey.get(k) ?? null : null;
    },
    platesOf: (key)=>(key ? platesOfKey.get(key) : undefined) ?? new Set()
  };
}
// ── end task 15 helper ──
const METABASE_URL = "http://metabaselatest-dy7gqwqrma-el.a.run.app/api/public/card/f79c5050-213f-4a6e-962f-1369de907cdb/query/json?parameters=%5B%5D";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const DEDUP_SECONDS = 100;
// RSA_TEAM is no longer hardcoded — loaded dynamically from rsa_vehicle_assignments
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type'
};
async function writeHeartbeat(sb, status, durationMs, rowsAffected = null, errorMessage = null) {
  try {
    await sb.from('sync_heartbeats').insert({
      function_name: 'rsa-ticket-sync',
      status,
      duration_ms: durationMs,
      rows_affected: rowsAffected,
      error_message: errorMessage,
      synced_at: new Date().toISOString()
    });
  } catch (_) {}
}
function todayIST() {
  const d = new Date();
  d.setMinutes(d.getMinutes() + 330);
  return d.toISOString().slice(0, 10);
}
// Returns current IST hour (0–23)
function hourIST() {
  return new Date(Date.now() + 330 * 60 * 1000).getUTCHours();
}
// Off-hours: midnight–6am IST — no RSA ops, skip all cron work
const OFF_HOURS_START = 0; // midnight IST
const OFF_HOURS_END = 6; // 6am IST (exclusive)
// ── Caller check (item 22.7, 17 Dec 2026): verify_jwt is on (the gateway checks the signature). Allowed: the service
// role (pg_cron job 17 sends the Vault secret service_role_key), or a signed-in user of v8/rsa.html (Refresh and date range) with feature rsa-warroom/rsa-admin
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
const PAGE_FEATURES = ['rsa-warroom', 'rsa-admin'];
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
    headers: CORS
  });
  if (!await callerAllowed(req)) return new Response(JSON.stringify({
    error: 'forbidden'
  }), {
    status: 401,
    headers: {
      ...CORS,
      'Content-Type': 'application/json'
    }
  });
  const t0 = Date.now();
  const sb = createClient(SUPABASE_URL, SERVICE_KEY);
  const now = new Date().toISOString();
  let start_date = todayIST();
  let end_date = todayIST();
  let isScheduled = true;
  try {
    const body = await req.json().catch(()=>({}));
    if (body.start_date) {
      start_date = body.start_date;
      isScheduled = false;
    }
    if (body.end_date) {
      end_date = body.end_date;
      isScheduled = false;
    }
  } catch (_) {}
  // ── Off-hours guard: skip cron runs midnight–6am IST (no ops, saves ~180 DB hits/day) ──
  if (isScheduled) {
    const h = hourIST();
    if (h >= OFF_HOURS_START && h < OFF_HOURS_END) {
      return new Response(JSON.stringify({
        skipped: true,
        reason: 'off-hours',
        ist_hour: h
      }), {
        headers: {
          'Content-Type': 'application/json',
          ...CORS
        }
      });
    }
  }
  // ── Step 0: RSA team tracking — dynamic from rsa_vehicle_assignments ──
  if (isScheduled) {
    try {
      // Load all active assignments with tech name via FK join
      const { data: assignments } = await sb.from('rsa_vehicle_assignments').select('chassis_number, reg_number, rsa_technicians(name)').eq('is_active', true);
      if (assignments && assignments.length > 0) {
        const chassisNos = assignments.map((a)=>a.chassis_number).filter(Boolean);
        const { data: teamLocs } = await sb.from('bike_location_cache').select('chassis_number,lat,lng').in('chassis_number', chassisNos);
        const locMap = {};
        (teamLocs || []).forEach((loc)=>{
          if (loc.chassis_number) locMap[loc.chassis_number] = {
            lat: loc.lat,
            lng: loc.lng
          };
        });
        const teamRows = assignments.map((a)=>{
          const loc = locMap[a.chassis_number];
          if (!loc || !loc.lat || !loc.lng) return null;
          return {
            name: a.rsa_technicians?.name || 'Unknown',
            chassis: a.chassis_number,
            reg_number: a.reg_number,
            lat: loc.lat,
            lng: loc.lng,
            synced_at: now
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
      const { data } = await sb.from('app_settings').select('value').eq('key', 'rsa_ticket_last_sync').single();
      if (data?.value) {
        const elapsed = (Date.now() - new Date(data.value).getTime()) / 1000;
        if (elapsed < DEDUP_SECONDS) {
          return new Response(JSON.stringify({
            skipped: true,
            elapsed_seconds: Math.round(elapsed)
          }), {
            headers: {
              'Content-Type': 'application/json',
              ...CORS
            }
          });
        }
      }
    } catch (_) {}
    try {
      await sb.from('app_settings').upsert({
        key: 'rsa_ticket_last_sync',
        value: now,
        updated_at: now
      }, {
        onConflict: 'key'
      });
    } catch (_) {}
  }
  // ── Step 2: Ticket sync from Metabase ──
  try {
    console.log(`Syncing RSA tickets for ${start_date} → ${end_date}`);
    const res = await fetch(METABASE_URL);
    if (!res.ok) throw new Error(`Metabase error: ${res.status}`);
    const all = await res.json();
    const filtered = all.filter((r)=>{
      const d = (r.Created_at_IST || '').slice(0, 10);
      return d >= start_date && d <= end_date;
    });
    console.log(`Filtered: ${filtered.length}`);
    const records = filtered.filter((r)=>r.ticketNumber).map((r)=>({
        ticket_number: String(r.ticketNumber),
        status: r.status ?? null,
        category: r.category ?? null,
        reg_number: r['Reg Number'] ?? null,
        technician_name: r['Technician Name'] ?? null,
        fault_details: r.faultDetails ?? null,
        created_at_ist: r.Created_at_IST ?? null,
        inprogress_at_ist: r.InProgress_at_IST ?? null,
        resolved_at_ist: r.Resolved_at_IST ?? null,
        tat_minutes: r.TAT_Minutes ?? null,
        city: r.city ?? null,
        lat: r.Bass_Lat ?? null,
        lng: r.Bass_Lng ?? null,
        bass_location_time_ist: r.Bass_Location_Time_IST ?? null,
        customer_name: r.customerName ?? null,
        customer_phone: r.customerPhone ?? null,
        synced_at: now
      }));
    const openTickets = records.filter((r)=>r.status !== 'DONE' && r.reg_number);
    const liveLocMap = {};
    if (openTickets.length > 0) {
      const { data: liveRows } = await sb.from('bike_location_cache').select('reg_number,lat,lng').in('reg_number', openTickets.map((r)=>r.reg_number));
      (liveRows || []).forEach((row)=>{
        if (row.reg_number) liveLocMap[row.reg_number] = {
          lat: row.lat,
          lng: row.lng
        };
      });
      // Task 15: plates not in the location feed -> the same bike's chassis via vehicle_plate_map.
      try {
        const missPlates = [
          ...new Set(openTickets.map((r)=>r.reg_number).filter((p)=>!liveLocMap[p]))
        ];
        if (missPlates.length > 0) {
          const idx = plateIndex(await plateMapRows(sb, missPlates));
          const chOf = new Map();
          for (const p of missPlates){
            const ch = idx.chassisOf(p);
            if (ch) chOf.set(p, ch);
          }
          const chassis = [
            ...new Set(chOf.values())
          ];
          const byCh = {};
          for(let i = 0; i < chassis.length; i += 200){
            const { data: g } = await sb.from('bike_location_cache').select('chassis_number,lat,lng').in('chassis_number', chassis.slice(i, i + 200));
            (g || []).forEach((row)=>{
              if (row.chassis_number) byCh[normPlate(row.chassis_number)] = {
                lat: row.lat,
                lng: row.lng
              };
            });
          }
          for (const [p, ch] of chOf){
            if (byCh[ch]) liveLocMap[p] = byCh[ch];
          }
        }
      } catch (e) {
        console.error('plate map fallback error:', String(e));
      }
      records.forEach((r)=>{
        if (r.status !== 'DONE' && liveLocMap[r.reg_number]) {
          r.live_lat = liveLocMap[r.reg_number].lat;
          r.live_lng = liveLocMap[r.reg_number].lng;
        }
      });
    }
    // 2.1: Upsert on ticket_number (PK)
    const BATCH = 200;
    for(let i = 0; i < records.length; i += BATCH){
      const { error } = await sb.from('rsa_tickets_cache').upsert(records.slice(i, i + BATCH), {
        onConflict: 'ticket_number'
      });
      if (error) throw new Error(`Upsert error: ${error.message}`);
    }
    // 2.2: Backfill action_taken from ticket_events
    try {
      const doneNos = records.filter((r)=>r.status === 'DONE').map((r)=>r.ticket_number);
      if (doneNos.length > 0) {
        const { data: evRows } = await sb.from('ticket_events').select('ticket_number,resolution_type').in('ticket_number', doneNos).eq('event_type', 'completed').not('resolution_type', 'is', null).order('created_at', {
          ascending: false
        });
        if (evRows && evRows.length > 0) {
          const seen = new Set();
          const updates = [];
          for (const ev of evRows){
            if (!seen.has(ev.ticket_number)) {
              seen.add(ev.ticket_number);
              updates.push({
                ticket_number: ev.ticket_number,
                action_taken: ev.resolution_type
              });
            }
          }
          for (const upd of updates){
            await sb.from('rsa_tickets_cache').update({
              action_taken: upd.action_taken
            }).eq('ticket_number', upd.ticket_number);
          }
          console.log(`action_taken backfill: ${updates.length} rows`);
        }
      }
    } catch (e) {
      console.error('action_taken backfill error:', String(e));
    }
    if (isScheduled && openTickets.length > 0) {
      try {
        const trailRows = openTickets.filter((r)=>liveLocMap[r.reg_number]).map((r)=>({
            ticket_number: r.ticket_number,
            status: r.status,
            lat: liveLocMap[r.reg_number].lat,
            lng: liveLocMap[r.reg_number].lng,
            synced_at: now
          }));
        if (trailRows.length > 0) {
          await sb.from('rsa_ticket_locations').insert(trailRows);
          console.log(`Ticket trail: ${trailRows.length} rows`);
        }
      } catch (e) {
        console.error('Ticket trail error:', String(e));
      }
    }
    await writeHeartbeat(sb, 'success', Date.now() - t0, records.length);
    return new Response(JSON.stringify({
      success: true,
      count: records.length,
      start_date,
      end_date
    }), {
      headers: {
        'Content-Type': 'application/json',
        ...CORS
      }
    });
  } catch (err) {
    console.error('Ticket sync error:', String(err));
    await writeHeartbeat(sb, 'error', Date.now() - t0, null, String(err));
    return new Response(JSON.stringify({
      success: false,
      error: String(err)
    }), {
      status: 500,
      headers: {
        'Content-Type': 'application/json',
        ...CORS
      }
    });
  }
});
