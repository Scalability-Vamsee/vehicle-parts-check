/**
 * zone-cluster — Trace & Hunter
 * Runs at 6 PM IST (12:30 UTC) daily — Step 1 of the 6 PM sequence.
 * MUST run after recovery-blocked-sync (Step 0).
 *
 * Per city (NCR=1, BLR=2, HYD=5):
 *   1. Resolve active hunters from roster (overrides → template fallback)
 *   2. Load open recovery tickets + GPS from bike_location_cache
 *   3. Balanced k-means (k = active hunter count, max 4)
 *   4. Label clusters NE/NW/SE/SW relative to dynamic center (dot-product)
 *   5. Assign hunters to zones (by roster preference, then sequential)
 *   6. Upsert zone_configs rows
 *   7. UPDATE recovery_tickets: set zone + assigned_hunter_id + status='assigned'
 *      WHERE zone IS NULL AND city matches (unassigned tickets only)
 *
 * Tickets with null GPS stay zone=NULL / status='marked' (visible in "Location unknown" list).
 *
 * v14 (2026-12-16, task 15 plate change): GPS falls back to bike_id -> vehicle_plate_map chassis ->
 *   bike_location_cache chassis when the ticket's plate is not the one in the location feed; the
 *   blocked check matches the bike under either plate (blocked plates expanded via the map).
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { Delaunay } from 'https://esm.sh/d3-delaunay@6'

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

const SB_URL = Deno.env.get('SUPABASE_URL')!
const SB_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

// City definitions — id must match DMS city table
const CITIES = [
  { id: 1, aliases: ['ncr', 'delhi', 'new delhi', 'gurgaon', 'gurugram', 'noida', 'faridabad'] },
  { id: 2, aliases: ['bangalore', 'bengaluru', 'blr'] },
  { id: 5, aliases: ['hyderabad', 'hyd', 'secunderabad'] },
]

// Resolve city_id from a city_name string (case-insensitive)
function resolveCityId(cityName: string | null): number | null {
  if (!cityName) return null
  const lower = cityName.toLowerCase().trim()
  for (const city of CITIES) {
    if (city.aliases.some(a => lower.includes(a))) return city.id
  }
  return null
}

// ── Haversine ────────────────────────────────────────────────────────────────────────
function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371
  const dLat = (lat2 - lat1) * Math.PI / 180
  const dLng = (lng2 - lng1) * Math.PI / 180
  const sinDLat = Math.sin(dLat / 2)
  const sinDLng = Math.sin(dLng / 2)
  const a = sinDLat * sinDLat +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * sinDLng * sinDLng
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

function mean(arr: number[]): number {
  if (arr.length === 0) return 0
  return arr.reduce((s, v) => s + v, 0) / arr.length
}

// ── Balanced k-means ────────────────────────────────────────────────────────────
function balancedKMeans(
  points: Array<{ lat: number; lng: number }>,
  k: number,
  maxIter = 25
): number[] {
  const n = points.length

  if (k <= 0 || n === 0) return []
  if (k >= n) return points.map((_, i) => i % k)
  if (k === 1) return new Array(n).fill(0)

  const meanLat = mean(points.map(p => p.lat))
  const meanLng = mean(points.map(p => p.lng))
  let firstIdx = 0
  let minD = Infinity
  for (let i = 0; i < n; i++) {
    const d = haversineKm(points[i].lat, points[i].lng, meanLat, meanLng)
    if (d < minD) { minD = d; firstIdx = i }
  }

  const centroidIndices: number[] = [firstIdx]
  for (let c = 1; c < k; c++) {
    let maxD = -Infinity, chosen = 0
    for (let i = 0; i < n; i++) {
      const minDistToExisting = Math.min(
        ...centroidIndices.map(ci =>
          haversineKm(points[i].lat, points[i].lng, points[ci].lat, points[ci].lng)
        )
      )
      if (minDistToExisting > maxD) { maxD = minDistToExisting; chosen = i }
    }
    centroidIndices.push(chosen)
  }

  let centroids = centroidIndices.map(i => ({ lat: points[i].lat, lng: points[i].lng }))
  let assignments = new Array(n).fill(0)
  const targetMax = Math.ceil(n / k)

  for (let iter = 0; iter < maxIter; iter++) {
    for (let i = 0; i < n; i++) {
      let best = 0, bestD = Infinity
      for (let c = 0; c < k; c++) {
        const d = haversineKm(points[i].lat, points[i].lng, centroids[c].lat, centroids[c].lng)
        if (d < bestD) { bestD = d; best = c }
      }
      assignments[i] = best
    }

    const sizes = new Array(k).fill(0)
    for (const a of assignments) sizes[a]++

    let anyMoved = false
    for (let c = 0; c < k; c++) {
      while (sizes[c] > targetMax) {
        let bestPt = -1, bestDest = -1, bestCost = Infinity
        for (let i = 0; i < n; i++) {
          if (assignments[i] !== c) continue
          const curDist = haversineKm(points[i].lat, points[i].lng, centroids[c].lat, centroids[c].lng)
          for (let c2 = 0; c2 < k; c2++) {
            if (c2 === c || sizes[c2] >= targetMax) continue
            const newDist = haversineKm(points[i].lat, points[i].lng, centroids[c2].lat, centroids[c2].lng)
            const cost = newDist - curDist
            if (cost < bestCost) { bestCost = cost; bestPt = i; bestDest = c2 }
          }
        }
        if (bestPt === -1) break
        assignments[bestPt] = bestDest
        sizes[c]--
        sizes[bestDest]++
        anyMoved = true
      }
    }

    const prevCentroids = centroids.map(c => ({ ...c }))
    for (let c = 0; c < k; c++) {
      const pts = points.filter((_, i) => assignments[i] === c)
      if (pts.length === 0) continue
      centroids[c] = { lat: mean(pts.map(p => p.lat)), lng: mean(pts.map(p => p.lng)) }
    }

    const moved = centroids.some((c, i) =>
      haversineKm(c.lat, c.lng, prevCentroids[i].lat, prevCentroids[i].lng) > 0.05
    )
    if (!moved && !anyMoved) break
  }

  return assignments
}

// ── Zone labeling (NE/NW/SE/SW) ──────────────────────────────────────────────────────
function labelClusters(
  centroids: Array<{ lat: number; lng: number }>,
  center: { lat: number; lng: number }
): string[] {
  const ALL_LABELS = ['NE', 'NW', 'SE', 'SW']
  const VECTORS: Record<string, { dlat: number; dlng: number }> = {
    'NE': { dlat: 1, dlng: 1 },
    'NW': { dlat: 1, dlng: -1 },
    'SE': { dlat: -1, dlng: 1 },
    'SW': { dlat: -1, dlng: -1 },
  }

  const k = centroids.length
  const labels = new Array<string>(k)
  const usedLabels = new Set<string>()
  const usedCi = new Set<number>()

  type Scored = { ci: number; label: string; score: number }
  const scored: Scored[] = []

  for (let ci = 0; ci < k; ci++) {
    const dlat = centroids[ci].lat - center.lat
    const dlng = centroids[ci].lng - center.lng
    for (const label of ALL_LABELS) {
      const v = VECTORS[label]
      scored.push({ ci, label, score: dlat * v.dlat + dlng * v.dlng })
    }
  }

  scored.sort((a, b) => b.score - a.score)
  for (const s of scored) {
    if (usedCi.has(s.ci) || usedLabels.has(s.label)) continue
    labels[s.ci] = s.label
    usedCi.add(s.ci)
    usedLabels.add(s.label)
    if (usedCi.size === k) break
  }

  return labels
}

// ── Roster loading ──────────────────────────────────────────────────────────────────────
interface HunterSlot { hunter_id: string; preferred_zones: string[] }

async function getActiveHunters(
  sb: ReturnType<typeof createClient>,
  cityId: number,
  todayDateStr: string,
  todayDow: number
): Promise<HunterSlot[]> {
  const { data: overrides } = await sb
    .from('roster_overrides')
    .select('hunter_id, zones, status')
    .eq('city_id', cityId)
    .eq('date', todayDateStr)

  const overrideMap = new Map<string, { zones: string[]; status: string }>()
  for (const o of (overrides ?? [])) {
    overrideMap.set(o.hunter_id, { zones: o.zones ?? [], status: o.status })
  }

  const { data: templates } = await sb
    .from('roster_template')
    .select('hunter_id, default_zones')
    .eq('city_id', cityId)
    .eq('day_of_week', todayDow)

  const hunters: HunterSlot[] = []
  const seen = new Set<string>()

  for (const [hunterId, override] of overrideMap.entries()) {
    seen.add(hunterId)
    if (override.status === 'active') {
      hunters.push({ hunter_id: hunterId, preferred_zones: override.zones })
    }
  }

  for (const t of (templates ?? [])) {
    if (seen.has(t.hunter_id)) continue
    if ((t.default_zones ?? []).length > 0) {
      hunters.push({ hunter_id: t.hunter_id, preferred_zones: t.default_zones ?? [] })
    }
  }

  return hunters
}

// ── Hunter → Zone assignment ──────────────────────────────────────────────────────────
function assignHuntersToZones(
  hunters: HunterSlot[],
  zoneLabels: string[]
): Map<string, string> {
  const result = new Map<string, string>()
  const usedHunters = new Set<string>()

  for (const label of zoneLabels) {
    const preferred = hunters.find(
      h => !usedHunters.has(h.hunter_id) && h.preferred_zones.includes(label)
    )
    if (preferred) {
      result.set(label, preferred.hunter_id)
      usedHunters.add(preferred.hunter_id)
    }
  }

  for (const label of zoneLabels) {
    if (result.has(label)) continue
    const available = hunters.find(h => !usedHunters.has(h.hunter_id))
    if (available) {
      result.set(label, available.hunter_id)
      usedHunters.add(available.hunter_id)
    }
  }

  return result
}

// ── Heartbeat ───────────────────────────────────────────────────────────────────────────
async function writeHeartbeat(
  sb: ReturnType<typeof createClient>,
  status: string,
  durationMs: number,
  rows: number | null = null,
  errorMessage: string | null = null
) {
  try {
    await sb.from('sync_heartbeats').insert({
      function_name: 'zone-cluster',
      status,
      duration_ms: durationMs,
      rows_affected: rows,
      error_message: errorMessage,
      synced_at: new Date().toISOString(),
    })
  } catch (_) {}
}

// ── Main ─────────────────────────────────────────────────────────────────────────────────
Deno.serve(async (_req) => {
  const t0 = Date.now()
  const sb = createClient(SB_URL, SB_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  try {
    const nowUtc = new Date()
    const nowIst = new Date(nowUtc.getTime() + 5.5 * 60 * 60 * 1000)
    const todayDateStr = nowIst.toISOString().slice(0, 10)
    const todayDow = nowIst.getUTCDay()

    const { data: allTickets, error: ticketErr } = await sb
      .from('recovery_tickets')
      .select('id, bike_id, reg_number, city_name, zone, status, assigned_hunter_id')
      .not('status', 'in', '("cancelled","at_hub")')

    if (ticketErr) throw new Error(`Failed to load tickets: ${ticketErr.message}`)
    if (!allTickets?.length) {
      await writeHeartbeat(sb, 'success', Date.now() - t0, 0, 'No open tickets')
      return new Response(JSON.stringify({ ok: true, note: 'No open tickets' }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const { data: gpsRows } = await sb
      .from('bike_location_cache')
      .select('chassis_number, reg_number, lat, lng, baas_location_time')

    type Pt = { lat: number; lng: number; ts: string | null }
    const gpsByPlate = new Map<string, Pt>()
    const gpsByChassis = new Map<string, Pt>()
    for (const g of gpsRows ?? []) {
      if (g.lat == null || g.lng == null) continue
      const pt = { lat: Number(g.lat), lng: Number(g.lng), ts: g.baas_location_time }
      if (g.reg_number) gpsByPlate.set(normPlate(g.reg_number), pt)
      if (g.chassis_number) gpsByChassis.set(normPlate(g.chassis_number), pt)
    }

    // Task 15: GPS by the ticket's plate first; when that misses (the location feed carries the
    // bike's other plate), go bike_id -> vehicle_plate_map chassis -> bike_location_cache chassis.
    const gpsOf = new Map<string, Pt>()
    const gpsMisses: any[] = []
    for (const t of allTickets) {
      const pt = gpsByPlate.get(normPlate(t.reg_number))
      if (pt) gpsOf.set(t.id, pt)
      else gpsMisses.push(t)
    }
    if (gpsMisses.length) {
      const idx = plateIndex(await plateMapRows(sb, gpsMisses.map(t => t.reg_number), gpsMisses.map(t => t.bike_id)))
      for (const t of gpsMisses) {
        const ch = idx.chassisOf(t.reg_number, t.bike_id)
        const pt = ch ? gpsByChassis.get(ch) : undefined
        if (pt) gpsOf.set(t.id, pt)
      }
    }

    // Task 15: a police-blocked bike stays blocked under either plate (match by vehicle).
    const { data: blocked } = await sb
      .from('recovery_blocked_vehicles')
      .select('reg_number')
    const blockedPlates = new Set((blocked ?? []).map((b: any) => normPlate(b.reg_number)))
    const blockedBikeIds = new Set<number>()
    for (const r of await plateMapRows(sb, [...blockedPlates], [], true)) {
      blockedPlates.add(r.reg_number)
      if (r.bike_id != null) blockedBikeIds.add(Number(r.bike_id))
    }
    const isBlocked = (t: any) =>
      blockedPlates.has(normPlate(t.reg_number)) || (t.bike_id != null && blockedBikeIds.has(Number(t.bike_id)))

    const byCityId = new Map<number, typeof allTickets>()
    for (const ticket of allTickets) {
      const cityId = resolveCityId(ticket.city_name)
      if (!cityId) continue
      if (!byCityId.has(cityId)) byCityId.set(cityId, [])
      byCityId.get(cityId)!.push(ticket)
    }

    let totalAssigned = 0
    const cityResults: any[] = []

    for (const { id: cityId } of CITIES) {
      const cityTickets = byCityId.get(cityId) ?? []
      if (cityTickets.length === 0) {
        cityResults.push({ city_id: cityId, skipped: 'no_tickets' })
        continue
      }

      const hunters = await getActiveHunters(sb, cityId, todayDateStr, todayDow)
      const k = hunters.length > 0 ? Math.min(hunters.length, 4) : 4

      const eligible = cityTickets.filter(t =>
        t.reg_number &&
        !isBlocked(t) &&
        gpsOf.has(t.id)
      )

      if (eligible.length === 0) {
        cityResults.push({ city_id: cityId, skipped: 'no_gps_points', hunters: hunters.length })
        continue
      }

      const points = eligible.map(t => gpsOf.get(t.id)!)
      const dynamicCenter = {
        lat: mean(points.map(p => p.lat)),
        lng: mean(points.map(p => p.lng)),
      }

      const effectiveK = Math.min(k, eligible.length)
      const assignments = balancedKMeans(points, effectiveK)

      const clusterPoints: Array<Array<{ lat: number; lng: number }>> = Array.from(
        { length: effectiveK }, () => []
      )
      for (let i = 0; i < eligible.length; i++) {
        clusterPoints[assignments[i]].push(points[i])
      }

      const centroids = clusterPoints.map(pts => ({
        lat: mean(pts.map(p => p.lat)),
        lng: mean(pts.map(p => p.lng)),
      }))

      const zoneLabels = labelClusters(centroids, dynamicCenter)
      const zoneHunterMap = assignHuntersToZones(hunters.slice(0, effectiveK), zoneLabels)

      const cellPolys: (number[][] | null)[] = new Array(effectiveK).fill(null)
      try {
        const pad = 0.15
        const lats = points.map(p => p.lat)
        const lngs = points.map(p => p.lng)
        const bbox: [number, number, number, number] = [
          Math.min(...lngs) - pad, Math.min(...lats) - pad,
          Math.max(...lngs) + pad, Math.max(...lats) + pad,
        ]
        if (effectiveK === 1) {
          const [x0, y0, x1, y1] = bbox
          cellPolys[0] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]
        } else {
          const vpts = centroids.map(c => [c.lng, c.lat])
          const delaunay = Delaunay.from(vpts)
          const voronoi = delaunay.voronoi(bbox)
          for (let ci = 0; ci < effectiveK; ci++) {
            const poly = voronoi.cellPolygon(ci)
            cellPolys[ci] = poly ? poly.map((pt: number[]) => [pt[0], pt[1]]) : null
          }
        }
      } catch (e) {
        console.error(`Voronoi failed for city ${cityId}:`, (e as any)?.message)
      }

      const zoneConfigRows = zoneLabels.map((label, ci) => ({
        date:               todayDateStr,
        city_id:            cityId,
        zone_label:         label,
        hunter_id:          zoneHunterMap.get(label) ?? null,
        centroid_lat:       centroids[ci].lat,
        centroid_lng:       centroids[ci].lng,
        dynamic_center_lat: dynamicCenter.lat,
        dynamic_center_lng: dynamicCenter.lng,
        vehicle_count:      clusterPoints[ci].length,
        boundary_polygon:   cellPolys[ci] ? { type: 'Polygon', coordinates: [cellPolys[ci]] } : null,
      }))

      const { error: upsertErr } = await sb
        .from('zone_configs')
        .upsert(zoneConfigRows, { onConflict: 'date,city_id,zone_label' })

      if (upsertErr) {
        console.error(`zone_configs upsert failed for city ${cityId}:`, upsertErr.message)
        cityResults.push({ city_id: cityId, error: upsertErr.message })
        continue
      }

      const ticketZoneMap = new Map<string, { zone: string; hunter_id: string | null }>()
      for (let i = 0; i < eligible.length; i++) {
        const ci = assignments[i]
        const label = zoneLabels[ci]
        const hunterId = zoneHunterMap.get(label) ?? null
        ticketZoneMap.set(eligible[i].id, { zone: label, hunter_id: hunterId })
      }

      const toAssign = cityTickets.filter(t => t.zone === null || t.zone === undefined)
      let assignedCount = 0

      for (const ticket of toAssign) {
        const mapping = ticketZoneMap.get(ticket.id)
        if (!mapping) continue

        const { error: upErr } = await sb
          .from('recovery_tickets')
          .update({
            zone:               mapping.zone,
            assigned_hunter_id: mapping.hunter_id,
            city_id:            cityId,
            status:             'assigned',
            assigned_at:        new Date().toISOString(),
            is_base_list:       true,
          })
          .eq('id', ticket.id)
          .eq('status', 'marked')

        if (upErr) {
          console.error(`Failed to assign ticket ${ticket.id}:`, upErr.message)
          continue
        }

        assignedCount++
        totalAssigned++

        if (mapping.hunter_id) {
          await sb.from('recovery_ticket_events').insert({
            ticket_id:  ticket.id,
            event_type: 'reassigned',
            created_by: null,
            metadata:   {
              source:     'cron_zone_cluster',
              zone:       mapping.zone,
              hunter_id:  mapping.hunter_id,
              city_id:    cityId,
            },
          })
        }
      }

      cityResults.push({
        city_id:          cityId,
        k:                effectiveK,
        zones:            zoneLabels,
        eligible:         eligible.length,
        no_gps:           cityTickets.length - eligible.length,
        assigned_now:     assignedCount,
        already_had_zone: cityTickets.filter(t => t.zone != null).length,
      })
    }

    await writeHeartbeat(sb, 'success', Date.now() - t0, totalAssigned)
    return new Response(
      JSON.stringify({ ok: true, total_assigned: totalAssigned, cities: cityResults }),
      { headers: { 'Content-Type': 'application/json' } }
    )

  } catch (err: any) {
    console.error('zone-cluster error:', err)
    await writeHeartbeat(sb, 'failure', Date.now() - t0, null, err.message)
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    })
  }
})
