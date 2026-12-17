import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
// jc-booking-sync: Metabase card c1efbecd (bookings, CSV) -> public.jc_booking_history.
// Reader: v8/jc-approval.html booking panel (newest 8 bookings of a bike: order=id.desc&limit=8). Caller: pg_cron job 30
// (every 15 min) with the Vault secret service_role_key.
//
// v7 (17 Dec 2026, item 22.19 + 22.7, Claude helper F2; Vamsee: "Add all QC pending to task list and go ahead"):
//   * Cause: no success since 16 Oct. The card grew to about 501,000 bookings (43 MB CSV, Sep to Dec 2026, read 17 Dec);
//     v6 read the whole CSV into memory and every run died with "Memory limit exceeded" (function logs). The few runs that
//     got an answer logged "Metabase fetch failed: 400". v6 also deleted and re-inserted the whole table each run.
//   * Now: the CSV is streamed; for each line only the first two fields (id, reg_number) are read, and the newest
//     KEEP_PER_PLATE bookings per plate are kept (about 115,000 rows, all the page can show). Rows are written through
//     public.jc_booking_history_apply (inserts new ids, updates a row only when a value changed), then
//     public.jc_booking_history_trim deletes bookings that dropped out (FleetPro migration 20261217000003).
//   * Guards: a card with fewer than MIN_CARD_ROWS rows, or a CSV without the expected columns, touches nothing.
//   * Caller check: verify_jwt is on (the gateway checks the signature) and the token's role must be service_role;
//     the public anon key gets 401. Heartbeat on success and on failure; time budget before the 150 s wall clock limit.
const METABASE_URL = "https://metabaselatest-dy7gqwqrma-el.a.run.app/api/public/card/c1efbecd-4686-49da-8117-795ba4a7e2f2/query/csv?parameters=%5B%5D";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const FN_NAME = "jc-booking-sync";
const KEEP_PER_PLATE = 8; // the page shows the newest 8 bookings of a bike
const MIN_CARD_ROWS = 100000; // the card gave 501,416 rows on 17 Dec 2026
const BATCH = 20000;
const BUDGET_MS = 125000;
const COLS = ["id", "reg_number", "bike_id", "status", "booking_started_at_ist", "booking_ended_at_ist", "created_for_bike_change", "intrip_dues"];

// ── Caller check (item 22.7): only the service role (the cron job sends the Vault secret service_role_key) ──
function callerIsServiceRole(req: Request): boolean {
  const h = req.headers.get("Authorization") ?? "";
  const tok = h.startsWith("Bearer ") ? h.slice(7) : "";
  const part = tok.split(".")[1];
  if (!part) return false;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (part.length % 4)) % 4);
    return JSON.parse(atob(b64)).role === "service_role";
  } catch {
    return false;
  }
}

async function writeHeartbeat(sb: any, status: string, durationMs: number, rowsAffected: number | null = null, errorMessage: string | null = null) {
  try {
    await sb.from("sync_heartbeats").insert({
      function_name: FN_NAME, status, duration_ms: durationMs, rows_affected: rowsAffected,
      error_message: errorMessage ? errorMessage.slice(0, 500) : null, synced_at: new Date().toISOString(),
    });
  } catch (_) {}
}

// One CSV record -> fields (RFC 4180: quotes, commas, doubled quotes). Fast path when there is no quote.
function parseRecord(line: string): string[] {
  if (line.indexOf('"') < 0) return line.split(",");
  const out: string[] = []; let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur); return out;
}
const quotesOdd = (s: string) => { let n = 0, i = -1; while ((i = s.indexOf('"', i + 1)) >= 0) n++; return n % 2 === 1; };
const nn = (v: string | undefined) => (v === undefined || v === "" || v === "null" || v === "NULL") ? null : v;

Deno.serve(async (req: Request) => {
  if (!callerIsServiceRole(req)) return new Response(JSON.stringify({ error: "forbidden" }), { status: 401, headers: { "Content-Type": "application/json" } });
  const t0 = Date.now();
  const left = () => BUDGET_MS - (Date.now() - t0);
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  try {
    const res = await fetch(METABASE_URL, { signal: AbortSignal.timeout(90000) });
    if (!res.ok) throw new Error(`Metabase fetch failed: ${res.status} ${(await res.text()).slice(0, 120)}`);

    // Stream the CSV; per plate keep the newest KEEP_PER_PLATE [id, raw line], sorted by id descending.
    const plates = new Map<string, Array<[number, string]>>();
    let ci: Record<string, number> | null = null, fast = false, total = 0, buf = "", pending = "";
    const onLine = (raw: string) => {
      let line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (pending) { line = pending + "\n" + line; pending = ""; }
      if (line.indexOf('"') >= 0 && quotesOdd(line)) { pending = line; return; }
      if (line === "") return;
      if (!ci) {
        const head = parseRecord(line.replace(/^﻿/, "")).map((h) => h.trim());
        ci = {}; head.forEach((h, i) => { ci![h] = i; });
        for (const c of COLS) if (ci[c] === undefined) throw new Error(`Card has no column ${c} (columns: ${head.join(", ")})`);
        fast = ci.id === 0 && ci.reg_number === 1;
        return;
      }
      total++;
      let id: number, reg: string;
      if (fast && line.indexOf('"') < 0) {
        const c1 = line.indexOf(","), c2 = line.indexOf(",", c1 + 1);
        id = Number(line.slice(0, c1)); reg = line.slice(c1 + 1, c2 < 0 ? undefined : c2).trim();
      } else {
        const f = parseRecord(line); id = Number(f[ci.id]); reg = (f[ci.reg_number] ?? "").trim();
      }
      if (!Number.isFinite(id) || !reg) return;
      let arr = plates.get(reg);
      if (!arr) { arr = []; plates.set(reg, arr); }
      if (arr.length >= KEEP_PER_PLATE && id <= arr[arr.length - 1][0]) return;
      let k = arr.length;
      while (k > 0 && arr[k - 1][0] < id) k--;
      arr.splice(k, 0, [id, line]);
      if (arr.length > KEEP_PER_PLATE) arr.pop();
    };
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (buf + value).split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) onLine(l);
    }
    if (buf) onLine(buf);
    if (pending) onLine("");
    if (total < MIN_CARD_ROWS) throw new Error(`Card returned only ${total} rows (expected over ${MIN_CARD_ROWS}); not touching jc_booking_history`);

    // Kept lines -> compact rows [id, reg, bike_id, status, started, ended, created_for_bike_change, intrip_dues]
    const c = ci!;
    const seen = new Set<number>();
    const rows: unknown[][] = [];
    for (const arr of plates.values()) for (const [id, line] of arr) {
      if (seen.has(id)) continue;
      seen.add(id);
      const f = parseRecord(line);
      const bike = nn(f[c.bike_id]);
      rows.push([id, f[c.reg_number].trim(), bike === null ? null : Number(bike), nn(f[c.status]), nn(f[c.booking_started_at_ist]),
        nn(f[c.booking_ended_at_ist]), nn(f[c.created_for_bike_change]), nn(f[c.intrip_dues])]);
    }
    plates.clear();

    let written = 0;
    for (let i = 0; i < rows.length; i += BATCH) {
      if (left() <= 0) throw new Error(`Time budget reached after ${i} of ${rows.length} rows`);
      const { data, error } = await sb.rpc("jc_booking_history_apply", { p_rows: rows.slice(i, i + BATCH) });
      if (error) throw new Error(`apply failed at ${i}: ${error.message}`);
      written += Number(data) || 0;
    }
    if (left() <= 0) throw new Error("Time budget reached before the trim");
    const { data: del, error: delErr } = await sb.rpc("jc_booking_history_trim", { p_keep: [...seen] });
    if (delErr) throw new Error(`trim failed: ${delErr.message}`);
    const deleted = Number(del) || 0;
    const note = `card ${total} rows; kept ${rows.length} (newest ${KEEP_PER_PLATE} per plate); written ${written}; deleted ${deleted}`;
    console.log(note);
    await writeHeartbeat(sb, "success", Date.now() - t0, written + deleted, note);
    return new Response(JSON.stringify({ success: true, card_rows: total, kept: rows.length, written, deleted, ms: Date.now() - t0 }), { headers: { "Content-Type": "application/json" } });
  } catch (err) {
    const msg = (err as any)?.name === "TimeoutError" ? `Metabase fetch timed out (${Date.now() - t0} ms)` : String(err);
    console.error("Error:", msg);
    await writeHeartbeat(sb, "failure", Date.now() - t0, null, msg);
    return new Response(JSON.stringify({ success: false, error: msg }), { status: 500, headers: { "Content-Type": "application/json" } });
  }
});
