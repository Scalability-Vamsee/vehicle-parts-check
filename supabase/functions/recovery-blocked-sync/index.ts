/**
 * recovery-blocked-sync — Trace & Hunter
 * Runs at 6 PM IST (12:30 UTC) daily — Step 0 of the 6 PM sequence.
 *
 * Fetches the blocked vehicles Google Sheet (public CSV export),
 * full-replaces recovery_blocked_vehicles.
 *
 * Fail-safe: if Google Sheet fetch fails, keep existing table as-is.
 * This is Step 0 — must complete before zone-cluster (Step 1) runs.
 *
 * v9 (2026-12-16, task 15 plate change): each blocked plate's other plate(s) from vehicle_plate_map
 *   are inserted too (same police station and city), so every plate-based check blocks the bike
 *   under its old or new plate. If the map lookup fails, only the Sheet plates are written.
 * v10 (2026-12-16): the Sheet header changed on about 29 Oct 2026 from "Vehicle no, police station,
 *   city" to "reg_number, city_name, status, Station, Case type, days", so no plate column was found
 *   and every run since 29 Oct failed with "No valid rows parsed from sheet" (table frozen at the
 *   45 rows of 28 Oct). Header detection now accepts both layouts; plates are normalised (upper-case
 *   letters and digits) and de-duplicated; when Station is empty the status (Landlord / Parking) is
 *   kept in police_station so the reason stays visible.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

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

// Public Google Sheet — export as CSV
// Sheet: https://docs.google.com/spreadsheets/d/1btPXx08qDyQSOTWWZHEWHgTQuo1CC2pcL4s10Ndj6J4
const SHEET_CSV_URL =
  'https://docs.google.com/spreadsheets/d/1btPXx08qDyQSOTWWZHEWHgTQuo1CC2pcL4s10Ndj6J4/export?format=csv&gid=0'

function parseCSVLine(line: string): string[] {
  const result: string[] = []
  let cur = '', inQ = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (inQ && line[i+1] === '"') { cur += '"'; i++ }
      else inQ = !inQ
    } else if (ch === ',' && !inQ) { result.push(cur.trim()); cur = '' }
    else cur += ch
  }
  result.push(cur.trim())
  return result
}

async function writeHeartbeat(
  sb: ReturnType<typeof createClient>,
  status: string,
  durationMs: number,
  rows: number | null = null,
  errorMessage: string | null = null
) {
  try {
    await sb.from('sync_heartbeats').insert({
      function_name: 'recovery-blocked-sync',
      status,
      duration_ms: durationMs,
      rows_affected: rows,
      error_message: errorMessage,
      synced_at: new Date().toISOString()
    })
  } catch (_) {}
}

Deno.serve(async (_req) => {
  const t0 = Date.now()
  const sb = createClient(SB_URL, SB_KEY, { auth: { autoRefreshToken: false, persistSession: false } })

  try {
    // Fetch public sheet
    const res = await fetch(SHEET_CSV_URL, { signal: AbortSignal.timeout(30000) })
    if (!res.ok) {
      const msg = `Google Sheet fetch failed: ${res.status}`
      console.warn(msg, '— keeping existing blocked list')
      await writeHeartbeat(sb, 'failure', Date.now() - t0, null, msg)
      return new Response(JSON.stringify({ ok: false, warn: msg, kept_existing: true }), {
        headers: { 'Content-Type': 'application/json' }
      })
    }

    const csvText = await res.text()
    const lines = csvText.split('\n').filter(l => l.trim())
    if (lines.length < 2) {
      const msg = 'Sheet appears empty or header-only'
      await writeHeartbeat(sb, 'failure', Date.now() - t0, 0, msg)
      return new Response(JSON.stringify({ ok: false, warn: msg }), {
        headers: { 'Content-Type': 'application/json' }
      })
    }

    // Columns: old layout "Vehicle no, police station, city";
    // since about 29 Oct 2026 "reg_number, city_name, status, Station, Case type, days" (v10).
    const headers = parseCSVLine(lines[0]).map(h => h.toLowerCase().trim())
    const regIdx    = headers.findIndex(h => h.includes('vehicle') || h.startsWith('reg'))
    const psIdx     = headers.findIndex(h => h.includes('police') || h.includes('station'))
    const cityIdx   = headers.findIndex(h => h.includes('city'))
    const statusIdx = headers.findIndex(h => h === 'status')
    if (regIdx < 0) {
      const msg = `No plate column in sheet header: ${headers.join(', ').slice(0, 200)}`
      await writeHeartbeat(sb, 'failure', Date.now() - t0, 0, msg)
      return new Response(JSON.stringify({ ok: false, warn: msg, kept_existing: true }), {
        headers: { 'Content-Type': 'application/json' }
      })
    }

    const now = new Date().toISOString()
    const rows: Array<{ reg_number: string; police_station: string | null; city: string | null; synced_at: string }> = []

    const sheetSeen = new Set<string>()
    for (const line of lines.slice(1)) {
      const cols = parseCSVLine(line)
      const regNumber = normPlate(cols[regIdx])
      if (regNumber.length < 4 || sheetSeen.has(regNumber)) continue
      sheetSeen.add(regNumber)
      const station = psIdx >= 0 ? (cols[psIdx]?.trim() || '') : ''
      const status  = statusIdx >= 0 ? (cols[statusIdx]?.trim() || '') : ''
      rows.push({
        reg_number:     regNumber,
        police_station: station || (status && status.toLowerCase() !== 'police station' ? status : '') || null,
        city:           cityIdx >= 0  ? (cols[cityIdx]?.trim() || null) : null,
        synced_at:      now
      })
    }

    if (rows.length === 0) {
      const msg = 'No valid rows parsed from sheet'
      await writeHeartbeat(sb, 'failure', Date.now() - t0, 0, msg)
      return new Response(JSON.stringify({ ok: false, warn: msg }), {
        headers: { 'Content-Type': 'application/json' }
      })
    }

    // Task 15: add the other plate(s) of each blocked bike (old <-> new) from vehicle_plate_map.
    const sheetCount = rows.length
    const seen = new Set(rows.map(r => normPlate(r.reg_number)))
    const mapRows = await plateMapRows(sb, rows.map(r => r.reg_number), [], true)
    const idx = plateIndex(mapRows)
    for (const r of rows.slice(0, sheetCount)) {
      for (const sib of idx.platesOf(idx.keyOf(r.reg_number))) {
        if (seen.has(sib)) continue
        seen.add(sib)
        rows.push({ reg_number: sib, police_station: r.police_station, city: r.city, synced_at: now })
      }
    }
    const siblingCount = rows.length - sheetCount

    // Full replace: delete all → insert fresh
    const { error: delErr } = await sb.from('recovery_blocked_vehicles').delete().neq('id', '00000000-0000-0000-0000-000000000000')
    if (delErr) throw new Error(`Delete failed: ${delErr.message}`)

    const BATCH = 200
    for (let i = 0; i < rows.length; i += BATCH) {
      const { error: insErr } = await sb.from('recovery_blocked_vehicles').insert(rows.slice(i, i + BATCH))
      if (insErr) throw new Error(`Insert failed at batch ${i}: ${insErr.message}`)
    }

    await writeHeartbeat(sb, 'success', Date.now() - t0, rows.length)
    return new Response(JSON.stringify({ ok: true, synced: rows.length, from_sheet: sheetCount, other_plates_added: siblingCount }), {
      headers: { 'Content-Type': 'application/json' }
    })

  } catch (err: any) {
    console.error('recovery-blocked-sync error:', err)
    await writeHeartbeat(sb, 'failure', Date.now() - t0, null, err.message)
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500, headers: { 'Content-Type': 'application/json' }
    })
  }
})
