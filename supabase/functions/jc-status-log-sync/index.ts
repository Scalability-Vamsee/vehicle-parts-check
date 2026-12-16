// ============================================================
// FUNCTION    : jc-status-log-sync   (cron jc-status-log-sync, every 15 min)
// PURPOSE     : Metabase card b1470077 (jc_jc_status_log_sync: job_card_status_log, last 90 days,
//               ~240k rows, ORDER BY reg_number) -> Supabase jc_jc_status_log.
// v6 (2026-10-13, bug log P15): v5 deleted the whole table and re-inserted every row in 1,000-row
//               batches. ~240 batches never finished inside the edge time limit, so most runs were killed
//               mid-insert and the table kept only the first ~110k rows by reg number (BLR / DL / HY 100%,
//               KA 25%, MH / NC / TG / UP 0%), and was empty / partial between the delete and the inserts.
//               Now: no delete-all. Each run upserts on id only the rows created in the last 3 IST days
//               (~8k), then deletes rows older than 90 days (the card's own window).
//               The CSV is streamed line by line (the whole 25 MB export ran out of worker memory); quoted
//               newlines inside a field (remarks) are kept.
// v8 (13 Oct): one-off backfill mode {"full":true,"part":k,"parts":6} (rows with id % 6 = k) — run once,
//               table = card (239,973 rows, 100% of plates). v9 (13 Oct): backfill mode removed again so the
//               public (verify_jwt false) endpoint can only run the cheap 3-day upsert. Re-add from git
//               history (v8) if a full reload is ever needed.
// v11 (16 Dec 2026, Vamsee "deploy and apply"): the card (v2 query, sql/rrr/RRR_JC_Status_Log_Sync.sql) now also
//               returns in-house DMS rows (jc_status_log) with NEGATIVE ids, so they never collide with old DMS
//               ids. v10 kept only id > 0 and dropped them; the filter is now id <> 0. In-house rows older than the
//               3-day window were loaded once from the card on 16 Dec.
// v12 (17 Dec 2026, Vamsee "deploy and apply", item 20 fix 19): verify_jwt ON and a service_role caller check; cron 32 now sends
//               the Vault service_role_key. Sync logic unchanged.
// Deployed via MCP (verify_jwt false, as v5); v11 via the Supabase CLI (--use-api, --no-verify-jwt); v12 via the Management API
// (verify_jwt true). This file is the source of record.
// ============================================================
import { createClient } from 'jsr:@supabase/supabase-js@2'

// Item 20 fix 19 (17 Dec 2026): only the service role may call this function. verify_jwt is on (the gateway checks the
// signature); here the token's role claim must be service_role, so the public anon key in every page cannot trigger it.
// The cron job sends the Vault secret service_role_key (never written in a file).
function callerIsServiceRole(req: Request): boolean {
  const h = req.headers.get('Authorization') ?? ''
  const tok = h.startsWith('Bearer ') ? h.slice(7) : ''
  const part = tok.split('.')[1]
  if (!part) return false
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4)
    return JSON.parse(atob(b64)).role === 'service_role'
  } catch {
    return false
  }
}

const METABASE_URL = 'https://metabaselatest-dy7gqwqrma-el.a.run.app/api/public/card/b1470077-f81c-4484-b78a-b5a86124d20c/query/csv?parameters=%5B%5D'
const BATCH = 1000
const RECENT_DAYS = 3
const KEEP_DAYS = 90
const FN_NAME = 'jc-status-log-sync'

async function writeHeartbeat(sb: any, status: string, durationMs: number, rowsAffected: number | null = null, errorMessage: string | null = null) {
  try { await sb.from('sync_heartbeats').insert({ function_name: FN_NAME, status, duration_ms: durationMs, rows_affected: rowsAffected, error_message: errorMessage ? errorMessage.slice(0, 500) : null, synced_at: new Date().toISOString() }) } catch (_) {}
}

// One CSV record -> fields. Fast path: no quotes -> plain split (native); else RFC 4180 (quotes, commas,
// doubled quotes). A record whose quotes are unbalanced continues on the next line (quoted newline).
function parseRecord(line: string): string[] {
  if (line.indexOf('"') < 0) return line.split(',')
  const out: string[] = []; let cur = '', q = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++ } else q = false } else cur += c }
    else if (c === '"') q = true
    else if (c === ',') { out.push(cur); cur = '' }
    else cur += c
  }
  out.push(cur); return out
}
const quotesOdd = (s: string) => { let n = 0, i = -1; while ((i = s.indexOf('"', i + 1)) >= 0) n++; return n % 2 === 1 }
// Streams the card's CSV (25 MB / 240k rows: holding it whole ran out of worker memory) and returns the
// records keep(firstField, lastField) accepts (id, created_at_ist), read without a full parse.
async function streamCsv(res: Response, keep: (firstField: string, lastField: string) => boolean) {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buf = '', head: string[] | null = null, pending = '', idx = 0
  const kept: string[][] = []
  const onLine = (raw: string) => {
    let line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (pending) { line = pending + '\n' + line; pending = '' }
    if (quotesOdd(line)) { pending = line; return }
    if (line === '') return
    if (!head) { head = parseRecord(line).map((h) => h.trim()); return }
    const k = line.lastIndexOf(','), last = line.slice(k + 1).replace(/"/g, ''), first = line.slice(0, line.indexOf(',')).replace(/"/g, '')
    idx++
    if (keep(first, last)) kept.push(parseRecord(line))
  }
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    const lines = (buf + value).split('\n')
    buf = lines.pop() ?? ''
    for (const l of lines) onLine(l)
  }
  if (buf) onLine(buf)
  if (pending) onLine('')
  return { head: head ?? [], rows: kept, total: idx }
}
const nn = (v: string | undefined) => (v === undefined || v === '' || v === 'null' || v === 'NULL') ? null : v
const istDay = (offsetDays: number) => new Date(Date.now() + 5.5 * 3600e3 - offsetDays * 86400e3).toISOString().slice(0, 10)

Deno.serve(async (_req: Request) => {
  if (!callerIsServiceRole(_req)) return new Response(JSON.stringify({ error: 'forbidden' }), { status: 401, headers: { 'Content-Type': 'application/json' } })
  const t0 = Date.now()
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  try {
    const res = await fetch(METABASE_URL)
    if (!res.ok) throw new Error(`Metabase fetch failed: ${res.status}`)
    const since = istDay(RECENT_DAYS)
    const { head, rows, total } = await streamCsv(res, (_id, created) => created >= since)
    if (total < 1000) throw new Error(`Card returned only ${total} rows — not touching jc_jc_status_log`)
    const ci: Record<string, number> = {}
    head.forEach((h, i) => { ci[h] = i })
    for (const c of ['id', 'reg_number', 'job_card_id', 'new_status', 'technician_name', 'dmsjcid', 'remarks', 'created_at_ist'])
      if (ci[c] === undefined) throw new Error(`Card has no column ${c}`)
    if (head[head.length - 1] !== 'created_at_ist' || head[0] !== 'id') throw new Error('id must be the first and created_at_ist the last column (fast checks)')
    const now = new Date().toISOString()
    const pick = rows.map((r) => ({
      id: Number(r[ci.id]), reg_number: nn(r[ci.reg_number]), job_card_id: nn(r[ci.job_card_id]), new_status: nn(r[ci.new_status]),
      technician_name: nn(r[ci.technician_name]), dmsjcid: nn(r[ci.dmsjcid]), remarks: nn(r[ci.remarks]),
      created_at_ist: nn(r[ci.created_at_ist]), synced_at: now,
    })).filter((r) => Number.isFinite(r.id) && r.id !== 0)

    let upserted = 0
    for (let i = 0; i < pick.length; i += BATCH) {
      const { error } = await sb.from('jc_jc_status_log').upsert(pick.slice(i, i + BATCH), { onConflict: 'id' })
      if (error) throw new Error(`Upsert failed at ${i}: ${error.message}`)
      upserted += Math.min(BATCH, pick.length - i)
    }
    // keep the card's 90-day window (created_at_ist is IST text 'YYYY-MM-DD HH:MM:SS…', sorts as text)
    const { error: delErr } = await sb.from('jc_jc_status_log').delete().lt('created_at_ist', istDay(KEEP_DAYS))
    if (delErr) throw new Error(`Purge failed: ${delErr.message}`)

    await writeHeartbeat(sb, 'success', Date.now() - t0, upserted, `recent since ${since}; card rows ${total}`)
    return Response.json({ ok: true, card_rows: total, upserted, ms: Date.now() - t0 })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    await writeHeartbeat(sb, 'failure', Date.now() - t0, null, msg)
    return Response.json({ ok: false, error: msg }, { status: 500 })
  }
})
