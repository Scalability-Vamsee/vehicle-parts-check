// v15 (17 Dec 2026, item 22.7, Vamsee 17 Dec: "lock the six unused functions"): verify_jwt on
//   and service role only (no caller found; kept, not deleted). Logic unchanged from the live v14.
/**
 * recovery-ticket-sync — Trace & Hunter
 * Runs every 5 minutes via cron.
 *
 * Step 1 (Q1): Fetch bikes currently in "marked for recovery" from Metabase.
 *              For each, create a new recovery_tickets row if none exists yet
 *              (anchor: source_ops_log_id) and the bike is not blocked.
 *              After insert, auto-assign mid-day additions to nearest zone centroid
 *              from today's zone_configs (if zone-cluster has already run today).
 *
 * Step 2 (Q2): Fetch open ticket reconciliation results from Metabase.
 *              Apply state-machine transitions:
 *                next_status = active            → cancel (customer_renewed)
 *                next_status = recovered         → update to in_transit
 *                next_status = oos               → close as at_hub
 *                next_status = marked for recovery → ignore (re-mark)
 *                next_status = NULL              → no-op
 *
 * Writes sync_heartbeats on completion.
 *
 * NOTE ON is_base_list:
 *   New tickets default to is_base_list=false (added mid-day / pre-6PM).
 *   zone-cluster sets is_base_list=true at 6 PM for the daily base list.
 *
 * v12 (2026-10-07): Metabase cards occasionally hang (about 6% of runs, mostly 00:00-06:00 IST;
 *   normal runs take ~11 s). A fetch that exceeds 45 s is now retried once (30 s) instead of
 *   failing the whole run; a retry is noted in the heartbeat's error_message.
 *
 * v14 (2026-12-16, task 15 plate change): the blocked check matches the bike under either plate
 *   (bike_id or any plate of a blocked bike, via vehicle_plate_map); mid-day auto-assign and the
 *   HO cache fall back to bike_id -> vehicle_plate_map chassis -> bike_location_cache chassis
 *   when the ticket's plate is not the one in the location feed.
 */ import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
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
const SB_URL = Deno.env.get('SUPABASE_URL');
const SB_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
// Metabase public question CSV endpoints
const Q1_URL = 'http://metabaselatest-dy7gqwqrma-el.a.run.app/api/public/card/8ef20d85-0485-4e85-b25a-9d7c96279d8e/query/csv?parameters=%5B%5D';
const Q2_URL = 'http://metabaselatest-dy7gqwqrma-el.a.run.app/api/public/card/67f2823d-e46c-49c0-90c1-51c8bc9e8340/query/csv?parameters=%5B%5D';
// Fetch a Metabase CSV with one retry. First attempt 45 s (same as before); if it times out or
// errors, one more attempt of 30 s. Records which question needed a retry.
const retried = [];
async function fetchCsvRetry(url, label) {
  const attempts = [
    45000,
    30000
  ];
  let lastErr = null;
  for(let i = 0; i < attempts.length; i++){
    try {
      const r = await fetch(url, {
        signal: AbortSignal.timeout(attempts[i])
      });
      if (!r.ok) throw new Error(`${label} ${r.status}`);
      const text = await r.text();
      if (i > 0) retried.push(label);
      return text;
    } catch (e) {
      lastErr = e;
      console.error(`${label} fetch attempt ${i + 1} failed:`, e?.message);
    }
  }
  throw lastErr ?? new Error(`${label} failed`);
}
// ── Haversine distance (km) ───────────────────────────────────────────────────
function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const a = sinDLat * sinDLat + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * sinDLng * sinDLng;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
// ── City name → city_id (same aliases as zone-cluster) ───────────────────────
const CITY_ALIASES = [
  {
    id: 1,
    aliases: [
      'ncr',
      'delhi',
      'new delhi',
      'gurgaon',
      'gurugram',
      'noida',
      'faridabad'
    ]
  },
  {
    id: 2,
    aliases: [
      'bangalore',
      'bengaluru',
      'blr'
    ]
  },
  {
    id: 5,
    aliases: [
      'hyderabad',
      'hyd',
      'secunderabad'
    ]
  }
];
function resolveCityId(cityName) {
  if (!cityName) return null;
  const lower = cityName.toLowerCase().trim();
  for (const c of CITY_ALIASES){
    if (c.aliases.some((a)=>lower.includes(a))) return c.id;
  }
  return null;
}
// ── CSV parser ────────────────────────────────────────────────────────────────
function parseCSV(text) {
  const lines = text.split('\n').filter((l)=>l.trim());
  if (lines.length < 2) return [];
  const headers = parseCSVLine(lines[0]);
  return lines.slice(1).map((line)=>{
    const vals = parseCSVLine(line);
    const row = {};
    headers.forEach((h, i)=>{
      row[h.trim()] = (vals[i] ?? '').trim();
    });
    return row;
  }).filter((r)=>Object.values(r).some((v)=>v !== ''));
}
function parseCSVLine(line) {
  const result = [];
  let cur = '', inQ = false;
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
    } else cur += ch;
  }
  result.push(cur);
  return result;
}
function num(v) {
  if (!v || v === '' || v === 'null') return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
}
function str(v) {
  return !v || v === '' || v === 'null' ? null : v;
}
// recovery_tickets.user_id is a uuid column, but the Q1 'user_id' field is a
// numeric booking user id (e.g. "447673") — inserting it throws
// "invalid input syntax for type uuid" and fails the WHOLE batch. Coerce to
// null unless it's a genuine uuid. (To actually persist the numeric id, the
// column type would need to change — separate migration.)
function uuidOrNull(v) {
  const s = str(v);
  return s && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s) ? s : null;
}
// Resolve the marked-at instant as a true UTC ISO string.
// Prefers marked_at_utc; if only marked_at_ist (IST wall-clock, no tz) is
// present, interprets it as +05:30 and converts to UTC — never stores IST raw.
function resolveMarkedAtUtc(utcVal, istVal) {
  const hasTz = (s)=>/[zZ]$|[+\-]\d{2}:?\d{2}$/.test(s);
  if (utcVal) {
    const v = utcVal.trim().replace(' ', 'T');
    const d = new Date(hasTz(v) ? v : v + 'Z') // bare = already UTC
    ;
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (istVal) {
    const v = istVal.trim().replace(' ', 'T');
    const d = new Date(hasTz(v) ? v : v + '+05:30') // bare = IST wall-clock
    ;
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}
// ── Heartbeat ────────────────────────────────────────────────────────────────
async function writeHeartbeat(sb, status, durationMs, rowsAffected = null, errorMessage = null) {
  try {
    await sb.from('sync_heartbeats').insert({
      function_name: 'recovery-ticket-sync',
      status,
      duration_ms: durationMs,
      rows_affected: rowsAffected,
      error_message: errorMessage,
      synced_at: new Date().toISOString()
    });
  } catch (_) {}
}
// ── HO dashboard cache rebuild ─────────────────────────────────────────────────
// Denormalised snapshot of open + today-recovered tickets with GPS pre-joined.
// Runs here (edge fn) so the HO dashboard reads ONE table — no client-side join,
// minimal Postgres RAM on Micro. Delete + reinsert (RSA pattern).
async function rebuildHoCache(sb) {
  const nowIst = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const dayStart = nowIst.toISOString().slice(0, 10) + 'T00:00:00+05:30';
  const COLS = 'id,bike_id,reg_number,city_id,city_name,zone,status,assigned_hunter_id,call_status,marked_at_utc,is_base_list,model_name,last_user_name,last_user_phone,mark_found_at,in_transit_at,at_hub_at';
  // Open tickets + today's at_hub (for the "Recovered today" tile)
  const { data: open } = await sb.from('recovery_tickets').select(COLS).not('status', 'in', '("cancelled","at_hub")');
  const { data: atHubToday } = await sb.from('recovery_tickets').select(COLS).eq('status', 'at_hub').gte('at_hub_at', dayStart);
  const byId = new Map();
  for (const r of [
    ...open ?? [],
    ...atHubToday ?? []
  ])byId.set(r.id, r);
  const tickets = [
    ...byId.values()
  ];
  const EMPTY = '00000000-0000-0000-0000-000000000000';
  if (tickets.length === 0) {
    await sb.from('recovery_tickets_cache').delete().neq('ticket_id', EMPTY);
    return 0;
  }
  // GPS from bike_location_cache (batched IN — runs once per cron, not per client)
  const regs = [
    ...new Set(tickets.map((t)=>t.reg_number).filter(Boolean))
  ];
  const gps = new Map();
  for(let i = 0; i < regs.length; i += 200){
    const { data: g } = await sb.from('bike_location_cache').select('reg_number,lat,lng,baas_location_time').in('reg_number', regs.slice(i, i + 200));
    for (const r of g ?? []){
      if (r.lat != null && r.lng != null) gps.set(r.reg_number, {
        lat: Number(r.lat),
        lng: Number(r.lng),
        ts: r.baas_location_time
      });
    }
  }
  // Task 15: tickets whose plate is not in the location feed -> bike_id / plate -> chassis.
  const gpsByTicket = new Map();
  const misses = tickets.filter((t)=>!gps.has(t.reg_number));
  if (misses.length) {
    const idx = plateIndex(await plateMapRows(sb, misses.map((t)=>t.reg_number), misses.map((t)=>t.bike_id)));
    const chOf = new Map();
    for (const t of misses){
      const ch = idx.chassisOf(t.reg_number, t.bike_id);
      if (ch) chOf.set(t.id, ch);
    }
    const chassis = [
      ...new Set(chOf.values())
    ];
    const byCh = new Map();
    for(let i = 0; i < chassis.length; i += 200){
      const { data: g } = await sb.from('bike_location_cache').select('chassis_number,lat,lng,baas_location_time').in('chassis_number', chassis.slice(i, i + 200));
      for (const r of g ?? []){
        if (r.lat != null && r.lng != null) byCh.set(normPlate(r.chassis_number), {
          lat: Number(r.lat),
          lng: Number(r.lng),
          ts: r.baas_location_time
        });
      }
    }
    for (const [id, ch] of chOf){
      const p = byCh.get(ch);
      if (p) gpsByTicket.set(id, p);
    }
  }
  const now = new Date().toISOString();
  const rows = tickets.map((t)=>{
    const p = gps.get(t.reg_number) ?? gpsByTicket.get(t.id);
    return {
      ticket_id: t.id,
      bike_id: t.bike_id,
      reg_number: t.reg_number,
      city_id: t.city_id,
      city_name: t.city_name,
      zone: t.zone,
      status: t.status,
      assigned_hunter_id: t.assigned_hunter_id,
      call_status: t.call_status,
      marked_at_utc: t.marked_at_utc,
      is_base_list: t.is_base_list,
      model_name: t.model_name,
      last_user_name: t.last_user_name,
      last_user_phone: t.last_user_phone,
      mark_found_at: t.mark_found_at,
      in_transit_at: t.in_transit_at,
      at_hub_at: t.at_hub_at,
      display_lat: p?.lat ?? null,
      display_lng: p?.lng ?? null,
      gps_ts: p?.ts ?? null,
      refreshed_at: now
    };
  });
  await sb.from('recovery_tickets_cache').delete().neq('ticket_id', EMPTY);
  const BATCH = 200;
  for(let i = 0; i < rows.length; i += BATCH){
    const { error } = await sb.from('recovery_tickets_cache').insert(rows.slice(i, i + BATCH));
    if (error) console.error('HO cache insert error:', error.message);
  }
  return rows.length;
}
// ── Main ─────────────────────────────────────────────────────────────────────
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
  const sb = createClient(SB_URL, SB_KEY, {
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  });
  let totalChanged = 0;
  retried.length = 0;
  try {
    // ── Parallel fetch Q1 + Q2 (was sequential — caused 55s+55s > 60s timeout) ──
    const [q1Result, q2Result] = await Promise.allSettled([
      fetchCsvRetry(Q1_URL, 'Q1'),
      fetchCsvRetry(Q2_URL, 'Q2')
    ]);
    const q1Text = q1Result.status === 'fulfilled' ? q1Result.value : null;
    const q2Text = q2Result.status === 'fulfilled' ? q2Result.value : null;
    const q1Err = q1Result.status === 'rejected' ? q1Result.reason?.message : null;
    const q2Err = q2Result.status === 'rejected' ? q2Result.reason?.message : null;
    if (q1Err) console.error('Q1 fetch failed:', q1Err);
    if (q2Err) console.error('Q2 fetch failed:', q2Err);
    // ── STEP 1: New ticket creation (Q1) ──────────────────────────────────────
    const q1Rows = q1Text ? parseCSV(q1Text) : [];
    const diag = {
      q1TextLen: q1Text?.length ?? 0,
      q1Rows: q1Rows.length,
      q1Headers: q1Text ? q1Text.split('\n')[0]?.split(',').slice(0, 5) : [],
      existingAnchorCount: 0,
      skippedNoId: 0,
      skippedBlocked: 0,
      skippedExists: 0,
      skippedNoBikeId: 0,
      skippedNoDate: 0,
      toInsertCount: 0,
      insertErrors: [],
      sampleRow: null
    };
    console.log(`Q1: text=${q1Text ? q1Text.length + 'b' : 'null'} rows=${q1Rows.length} firstLine=${q1Text?.split('\n')[0]?.slice(0, 80) ?? 'null'}`);
    if (q1Rows.length > 0) {
      // Load blocked vehicles set
      const { data: blocked } = await sb.from('recovery_blocked_vehicles').select('reg_number');
      const blockedSet = new Set((blocked ?? []).map((r)=>normPlate(r.reg_number)));
      // Task 15: a blocked bike stays blocked under either plate (all its plates + its bike_id).
      const blockedBikeIds = new Set();
      for (const r of (await plateMapRows(sb, [
        ...blockedSet
      ], [], true))){
        blockedSet.add(r.reg_number);
        if (r.bike_id != null) blockedBikeIds.add(Number(r.bike_id));
      }
      // Load existing open tickets to avoid duplicates (anchor = source_ops_log_id)
      const { data: existingTickets, error: existingErr } = await sb.from('recovery_tickets').select('source_ops_log_id').not('status', 'in', '("cancelled","at_hub")');
      if (existingErr) console.error('existingTickets query error:', existingErr.message);
      const existingAnchors = new Set((existingTickets ?? []).map((t)=>String(t.source_ops_log_id)));
      diag.existingAnchorCount = existingAnchors.size;
      console.log(`existingAnchors size=${existingAnchors.size}`);
      const toInsert = [];
      for (const row of q1Rows){
        const regNumber = str(row['reg_number']);
        const sourceOpsLogId = str(row['source_ops_log_id']);
        if (!regNumber || !sourceOpsLogId) {
          diag.skippedNoId++;
          if (!diag.sampleRow) diag.sampleRow = {
            reason: 'noId',
            keys: Object.keys(row).slice(0, 5),
            reg: row['reg_number'],
            id: row['source_ops_log_id']
          };
          continue;
        }
        const rowBikeId = num(row['bike_id']);
        if (blockedSet.has(normPlate(regNumber)) || rowBikeId != null && blockedBikeIds.has(Number(rowBikeId))) {
          diag.skippedBlocked++;
          continue;
        }
        if (existingAnchors.has(sourceOpsLogId)) {
          diag.skippedExists++;
          continue;
        }
        const bikeId = num(row['bike_id']);
        if (!bikeId) {
          diag.skippedNoBikeId++;
          continue;
        }
        const markedAtUtc = resolveMarkedAtUtc(str(row['marked_at_utc']), str(row['marked_at_ist']));
        if (!markedAtUtc) {
          diag.skippedNoDate++;
          if (!diag.sampleRow) diag.sampleRow = {
            reason: 'noDate',
            id: sourceOpsLogId,
            utc: row['marked_at_utc'],
            ist: row['marked_at_ist']
          };
          continue;
        }
        toInsert.push({
          bike_id: bikeId,
          source_ops_log_id: Number(sourceOpsLogId),
          user_id: uuidOrNull(row['user_id']),
          marked_at_utc: markedAtUtc,
          status: 'marked',
          call_status: 'none',
          is_base_list: false,
          reg_number: regNumber,
          model_name: str(row['model_name']),
          speed_segment: str(row['speed_segment']),
          city_name: str(row['city_name']),
          plan_type: str(row['plan_type']),
          last_user_name: str(row['last_user_name']),
          last_user_phone: str(row['last_user_phone']),
          referred_count: num(row['referred_count']) ?? 0
        });
      }
      diag.toInsertCount = toInsert.length;
      console.log(`toInsert count=${toInsert.length} sample_ids=${toInsert.slice(0, 3).map((t)=>t.source_ops_log_id).join(',')}`);
      if (toInsert.length > 0) {
        const BATCH = 100;
        for(let i = 0; i < toInsert.length; i += BATCH){
          const { error } = await sb.from('recovery_tickets').insert(toInsert.slice(i, i + BATCH));
          if (error) {
            console.error('Q1 insert error:', error.message, 'batch=', i, toInsert.slice(i, i + BATCH).map((t)=>t.source_ops_log_id));
            diag.insertErrors.push(error.message);
          } else totalChanged += toInsert.slice(i, i + BATCH).length;
        }
        // Log creation events + auto-assign to nearest zone centroid (if zone-cluster ran today)
        const { data: newTickets } = await sb.from('recovery_tickets').select('id, source_ops_log_id, bike_id, reg_number, city_name').in('source_ops_log_id', toInsert.map((t)=>t.source_ops_log_id));
        if (newTickets?.length) {
          await sb.from('recovery_ticket_events').insert(newTickets.map((t)=>({
              ticket_id: t.id,
              event_type: 'created',
              created_by: null,
              metadata: {
                source: 'cron_q1'
              }
            })));
          // Mid-day auto-assign: check if zone-cluster already ran today
          const nowUtc = new Date();
          const nowIst = new Date(nowUtc.getTime() + 5.5 * 60 * 60 * 1000);
          const todayDateStr = nowIst.toISOString().slice(0, 10);
          const { data: todayZones } = await sb.from('zone_configs').select('zone_label, hunter_id, centroid_lat, centroid_lng, city_id').eq('date', todayDateStr);
          if (todayZones && todayZones.length > 0) {
            // Get GPS for new tickets from bike_location_cache
            const newRegNums = newTickets.map((t)=>t.reg_number).filter(Boolean);
            const { data: newGps } = await sb.from('bike_location_cache').select('reg_number, lat, lng').in('reg_number', newRegNums);
            const newGpsMap = new Map((newGps ?? []).filter((g)=>g.lat != null && g.lng != null).map((g)=>[
                g.reg_number,
                {
                  lat: Number(g.lat),
                  lng: Number(g.lng)
                }
              ]));
            // Task 15: new tickets whose plate is not in the location feed -> chassis via the map.
            const newMisses = newTickets.filter((t)=>t.reg_number && !newGpsMap.has(t.reg_number));
            if (newMisses.length) {
              const idx = plateIndex(await plateMapRows(sb, newMisses.map((t)=>t.reg_number), newMisses.map((t)=>t.bike_id)));
              const chOf = new Map();
              for (const t of newMisses){
                const ch = idx.chassisOf(t.reg_number, t.bike_id);
                if (ch) chOf.set(t.reg_number, ch);
              }
              const chassis = [
                ...new Set(chOf.values())
              ];
              const byCh = new Map();
              for(let i = 0; i < chassis.length; i += 200){
                const { data: g } = await sb.from('bike_location_cache').select('chassis_number, lat, lng').in('chassis_number', chassis.slice(i, i + 200));
                for (const r of g ?? []){
                  if (r.lat != null && r.lng != null) byCh.set(normPlate(r.chassis_number), {
                    lat: Number(r.lat),
                    lng: Number(r.lng)
                  });
                }
              }
              for (const [reg, ch] of chOf){
                const p = byCh.get(ch);
                if (p) newGpsMap.set(reg, p);
              }
            }
            const nowIsoStr = new Date().toISOString();
            for (const ticket of newTickets){
              const cityId = resolveCityId(ticket.city_name);
              if (!cityId) continue;
              const gps = newGpsMap.get(ticket.reg_number);
              if (!gps) continue;
              const cityZones = todayZones.filter((z)=>z.city_id === cityId);
              if (cityZones.length === 0) continue;
              // Nearest centroid
              let bestZone = cityZones[0];
              let bestDist = haversineKm(gps.lat, gps.lng, bestZone.centroid_lat, bestZone.centroid_lng);
              for (const z of cityZones.slice(1)){
                const d = haversineKm(gps.lat, gps.lng, z.centroid_lat, z.centroid_lng);
                if (d < bestDist) {
                  bestDist = d;
                  bestZone = z;
                }
              }
              await sb.from('recovery_tickets').update({
                zone: bestZone.zone_label,
                assigned_hunter_id: bestZone.hunter_id ?? null,
                city_id: cityId,
                status: 'assigned',
                assigned_at: nowIsoStr,
                is_base_list: false
              }).eq('id', ticket.id).eq('status', 'marked');
              if (bestZone.hunter_id) {
                await sb.from('recovery_ticket_events').insert({
                  ticket_id: ticket.id,
                  event_type: 'reassigned',
                  created_by: null,
                  metadata: {
                    source: 'cron_q1_midday',
                    zone: bestZone.zone_label,
                    hunter_id: bestZone.hunter_id,
                    city_id: cityId
                  }
                });
              }
            }
          }
        }
      }
    }
    // ── STEP 2: Open ticket reconciliation (Q2) ───────────────────────────────
    // q2Text already fetched in parallel with Q1 above
    // Q2 returns invalid-query if table not ready — handle gracefully
    if (q2Text && !q2Text.includes('invalid-query') && !q2Text.includes('error')) {
      const q2Rows = parseCSV(q2Text);
      for (const row of q2Rows){
        const ticketId = str(row['ticket_id']);
        const nextStatus = str(row['next_status']);
        const nextAt = str(row['next_status_at_utc']);
        if (!ticketId || !nextStatus) continue;
        let updates = null;
        let eventType = null;
        let cancelReason = null;
        switch(nextStatus.toLowerCase()){
          case 'active':
            // Customer renewed — cancel ticket
            updates = {
              status: 'cancelled',
              cancel_reason: 'customer_renewed',
              cancelled_at: nextAt ?? new Date().toISOString()
            };
            eventType = 'cancelled';
            cancelReason = 'customer_renewed';
            break;
          case 'recovered':
            // Hunter loaded vehicle on porter → in_transit
            updates = {
              status: 'in_transit',
              in_transit_at: nextAt ?? new Date().toISOString()
            };
            eventType = 'in_transit';
            break;
          case 'oos':
            // Manually moved to hub (ops intervention) → at_hub
            updates = {
              status: 'at_hub',
              at_hub_at: nextAt ?? new Date().toISOString(),
              cancel_reason: 'ops_intervention'
            };
            eventType = 'at_hub';
            break;
          case 'marked for recovery':
            continue;
          default:
            continue;
        }
        if (updates) {
          const { error: upErr } = await sb.from('recovery_tickets').update(updates).eq('id', ticketId).not('status', 'in', '("cancelled","at_hub")');
          if (upErr) {
            console.error('Q2 update error:', upErr.message);
            continue;
          }
          totalChanged++;
          // Log event
          await sb.from('recovery_ticket_events').insert({
            ticket_id: ticketId,
            event_type: eventType,
            created_by: null,
            metadata: {
              source: 'cron_q2',
              next_status: nextStatus,
              cancel_reason: cancelReason
            }
          });
        }
      }
    }
    // ── STEP 3: Rebuild HO dashboard cache (GPS-enriched snapshot) ────────────
    let cached = 0;
    try {
      cached = await rebuildHoCache(sb);
    } catch (e) {
      console.error('rebuildHoCache failed:', e?.message);
    }
    // Derive heartbeat status from fetch outcomes
    const fetchErrors = [
      q1Err && `Q1: ${q1Err}`,
      q2Err && `Q2: ${q2Err}`
    ].filter(Boolean).join('; ');
    // sync_heartbeats CHECK allows only 'success'/'failure'. Any failed fetch → failure (with detail).
    const hbStatus = q1Err || q2Err ? 'failure' : 'success';
    const note = fetchErrors || (retried.length ? `retried ${retried.join('+')} once` : null);
    await writeHeartbeat(sb, hbStatus, Date.now() - t0, totalChanged, note);
    return new Response(JSON.stringify({
      ok: hbStatus === 'success',
      changed: totalChanged,
      cached,
      fetchErrors: fetchErrors || null,
      retried,
      diag
    }), {
      headers: {
        'Content-Type': 'application/json'
      }
    });
  } catch (err) {
    console.error('recovery-ticket-sync error:', err);
    await writeHeartbeat(sb, 'failure', Date.now() - t0, null, err.message);
    return new Response(JSON.stringify({
      error: err.message
    }), {
      status: 500,
      headers: {
        'Content-Type': 'application/json'
      }
    });
  }
});
