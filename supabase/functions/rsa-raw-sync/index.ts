import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
// rsa-raw-sync — full-column RSA ticket feed → public.rsa_tickets_raw
// Source: Metabase public card 24810530 ("RSA Raw Tickets Full", query in Bounce RRR/rsa_design/queries/RSA_Raw_Tickets_Full.sql).
// Default run = trailing WINDOW_DAYS (IST) via card start_date/end_date params.
// Body overrides: { start_date, end_date } (YYYY-MM-DD, IST) or { full: true }.
// Callers: pg_cron 117 (every 15 min, skipped 00:00-06:00 IST) and 118 (03:00 IST, { full: true }), both with the Vault
// secret service_role_key. The warroom pipeline (rsa-ticket-sync → rsa_tickets_cache) is untouched.
//
// v4 (17 Dec 2026, item 22.10 + 22.7, Claude helper F2; Vamsee: "Add all QC pending to task list and go ahead"):
//   * Since 15 Dec Metabase rejects public-card parameters without their id (HTTP 400), and v3 sent none: every window run
//     failed in under a second. Parameter ids are now read from the card (GET /api/public/card/<id>) and sent with
//     type string/= (the card's own type).
//   * On 17 Dec the card itself failed with ANY parameter (even reg_number alone: 400 "invalid-query"), while the plain
//     pull worked (17,091 rows in 12 s at 12:20 IST). So a window run whose parameter call fails falls back to the plain
//     pull and keeps only the window rows: the write stays small (about 1,000 rows), only the fetch is full. The
//     heartbeat note says mode=window-fallback-full and why. Fixing the card's [[ ]] clauses makes window fetches small again.
//   * Time budget: each fetch has a timeout and the run stops before the 150 s wall clock limit, so a failure heartbeat is
//     always written (the 03:00 IST full runs of 16 and 17 Dec were killed at 150 s with no heartbeat and no row written).
//   * Caller check: verify_jwt is on (the gateway checks the signature) and the token's role must be service_role; the
//     public anon key gets 401.
const CARD_ID = "24810530-de51-4840-8574-f71ac131adc9";
const CARD_META = `https://metabaselatest-dy7gqwqrma-el.a.run.app/api/public/card/${CARD_ID}`;
const METABASE = `${CARD_META}/query/json`;
const BUDGET_MS = 125000; // stop well before the 150 s wall clock limit so the failure heartbeat is written
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const WINDOW_DAYS = 7;
const BATCH = 500;
const OFF_HOURS_START = 0, OFF_HOURS_END = 6; // IST — no RSA ops, skip scheduled runs
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type"
};
function istNow() {
  return new Date(Date.now() + 330 * 60 * 1000);
}
function istDate(d) {
  return d.toISOString().slice(0, 10);
}
// Card emits IST wall-clock strings, some with a trailing Z (timestamptz sources).
// Store IST columns as naive timestamps: strip the Z.
function ist(v) {
  if (!v) return null;
  const s = String(v);
  return s.endsWith("Z") ? s.slice(0, -1) : s;
}
// Raw createdAt/resolvedAt are naive UTC strings → mark as UTC for timestamptz.
function utc(v) {
  if (!v) return null;
  const s = String(v);
  return /Z$|[+-]\d\d:?\d\d$/.test(s) ? s : s + "Z";
}
const num = (v)=>v === null || v === undefined || v === "" ? null : Number(v);
const txt = (v)=>v === null || v === undefined ? null : String(v);
// ── Caller check (item 22.7): only the service role (cron jobs send the Vault secret service_role_key) ──
function callerIsServiceRole(req) {
  const h = req.headers.get("Authorization") ?? "";
  const tok = h.startsWith("Bearer ") ? h.slice(7) : "";
  const part = tok.split(".")[1];
  if (!part) return false;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - part.length % 4) % 4);
    return JSON.parse(atob(b64)).role === "service_role";
  } catch  {
    return false;
  }
}
async function heartbeat(sb, status, ms, rows, err) {
  try {
    await sb.from("sync_heartbeats").insert({
      function_name: "rsa-raw-sync",
      status,
      duration_ms: ms,
      rows_affected: rows,
      error_message: err ? String(err).slice(0, 500) : null,
      synced_at: new Date().toISOString()
    });
  } catch (_) {}
}
// Card parameter ids (needed since 15 Dec 2026), read from the public card metadata.
async function paramIds(timeoutMs) {
  const res = await fetch(CARD_META, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`Metabase card metadata HTTP ${res.status}`);
  const meta = await res.json();
  const ids = {};
  for (const p of meta?.parameters ?? []) if (p?.slug && p?.id) ids[p.slug] = p.id;
  return ids;
}
// Returns the rows, or { failed: reason } when Metabase answers but the query fails (HTTP 400 or a non-array body).
// Network errors and timeouts throw.
async function fetchCard(params, timeoutMs) {
  const url = `${METABASE}?parameters=${encodeURIComponent(JSON.stringify(params))}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    const t = (await res.text()).slice(0, 120);
    if (res.status === 400) return { failed: `HTTP 400 ${t}` };
    throw new Error(`Metabase HTTP ${res.status} ${t}`);
  }
  const body = await res.json();
  return Array.isArray(body) ? body : { failed: `non-array body ${JSON.stringify(body).slice(0, 120)}` };
}
Deno.serve(async (req)=>{
  if (req.method === "OPTIONS") return new Response(null, {
    headers: CORS
  });
  if (!callerIsServiceRole(req)) return new Response(JSON.stringify({
    error: "forbidden"
  }), {
    status: 401,
    headers: {
      "Content-Type": "application/json",
      ...CORS
    }
  });
  const t0 = Date.now();
  const left = ()=>BUDGET_MS - (Date.now() - t0);
  const sb = createClient(SUPABASE_URL, SERVICE_KEY);
  let body = {};
  try {
    body = await req.json();
  } catch (_) {}
  const scheduled = !body.start_date && !body.end_date && !body.full;
  if (scheduled) {
    const h = istNow().getUTCHours();
    if (h >= OFF_HOURS_START && h < OFF_HOURS_END) return new Response(JSON.stringify({
      skipped: true,
      reason: "off-hours",
      ist_hour: h
    }), {
      headers: {
        "Content-Type": "application/json",
        ...CORS
      }
    });
  }
  const end = body.end_date || istDate(istNow());
  const start = body.start_date || istDate(new Date(istNow().getTime() - (WINDOW_DAYS - 1) * 86400000));
  const full = body.full === true;
  try {
    let rows = null;
    let mode = "window";
    let note = null;
    if (!full) {
      const ids = await paramIds(Math.min(20000, left()));
      if (!ids.start_date || !ids.end_date) {
        note = `card has no start_date/end_date parameter ids (${Object.keys(ids).join(", ") || "none"})`;
      } else {
        const got = await fetchCard([
          {
            id: ids.start_date,
            type: "string/=",
            target: [
              "variable",
              [
                "template-tag",
                "start_date"
              ]
            ],
            value: start
          },
          {
            id: ids.end_date,
            type: "string/=",
            target: [
              "variable",
              [
                "template-tag",
                "end_date"
              ]
            ],
            value: end
          }
        ], Math.min(60000, left()));
        if (Array.isArray(got)) rows = got;
        else note = `window call failed: ${got.failed}`;
      }
    }
    if (!rows) {
      mode = full ? "full" : "window-fallback-full";
      if (left() < 20000) throw new Error(`no time left for the plain pull (${note})`);
      const all = await fetchCard([], left() - 15000);
      if (!Array.isArray(all)) throw new Error(`plain pull failed: ${all.failed}`);
      if (all.length < 1000) throw new Error(`plain pull gave only ${all.length} rows; not touching rsa_tickets_raw`);
      rows = full ? all : all.filter((r)=>{
        const d = (r.Created_at_IST || "").slice(0, 10);
        return d >= start && d <= end;
      });
    }
    const now = new Date().toISOString();
    const recs = rows.filter((r)=>r.id).map((r)=>({
        id: String(r.id),
        ticket_number: txt(r.ticketNumber),
        customer_name: txt(r.customerName),
        customer_phone: txt(r.customerPhone),
        alternate_phone: txt(r.alternatePhone),
        category: txt(r.category),
        status: txt(r.status),
        booking_id: txt(r.bookingId),
        issue_category: txt(r.issueCategory),
        chassis_number: txt(r.chassisNumber),
        smpl_ticket_number: txt(r["SMPL Ticket Number"]),
        technician_name: txt(r["Technician Name"]),
        action_type: txt(r.actionType),
        resolution_type: txt(r.resolutionType),
        created_at: utc(r.createdAt),
        resolved_at: utc(r.resolvedAt),
        fault_details: txt(r.faultDetails),
        city: txt(r.city),
        cs_agent_name: txt(r["CS Agent Name"]),
        inprogress_by: txt(r["InProgress By"]),
        closed_by: txt(r["Closed By"]),
        shift: txt(r.Shift),
        tat_minutes: num(r.TAT_Minutes),
        tat_create_to_inprogress_minutes: num(r.TAT_Create_to_InProgress_Minutes),
        tat_inprogress_to_resolved_minutes: num(r.TAT_InProgress_to_Resolved_Minutes),
        tat_wh_minutes: num(r.TAT_WH_Minutes),
        tat_wh_create_to_inprogress_minutes: num(r.TAT_WH_Create_to_InProgress_Minutes),
        tat_wh_inprogress_to_resolved_minutes: num(r.TAT_WH_InProgress_to_Resolved_Minutes),
        created_at_ist: ist(r.Created_at_IST),
        resolved_at_ist: ist(r.Resolved_at_IST),
        inprogress_at_ist: ist(r.InProgress_at_IST),
        reg_number: txt(r["Reg Number"]),
        reopen_count: num(r.Reopen_Count),
        status_changes: num(r.Status_Changes),
        porter_booked_hub: txt(r.Porter_Booked_Hub),
        porter_crm: txt(r.Porter_CRM),
        porter_cost: num(r.Porter_Cost),
        bass_lat: num(r.Bass_Lat),
        bass_lng: num(r.Bass_Lng),
        bass_location_time_ist: ist(r.Bass_Location_Time_IST),
        internal_note_content: txt(r.Internal_Note_Content),
        feedback_rating: txt(r.Feedback_Rating),
        feedback_result: txt(r.Feedback_Result),
        feedback_step: txt(r.Feedback_Step),
        feedback_responded_at: utc(r.Feedback_Responded_At),
        action_type_log: txt(r.Action_Type_Log),
        action_type_changes: num(r.Action_Type_Changes),
        first_action_type: txt(r.First_Action_Type),
        last_action_type: txt(r.Last_Action_Type),
        synced_at: now
      }));
    for(let i = 0; i < recs.length; i += BATCH){
      if (left() <= 0) throw new Error(`time budget reached after ${i} of ${recs.length} rows (mode=${mode})`);
      const { error } = await sb.from("rsa_tickets_raw").upsert(recs.slice(i, i + BATCH), {
        onConflict: "id"
      });
      if (error) throw new Error(`Upsert error at batch ${i}: ${error.message}`);
    }
    await heartbeat(sb, "success", Date.now() - t0, recs.length, mode === "window" ? null : `mode=${mode}${note ? "; " + note : ""}`);
    return new Response(JSON.stringify({
      ok: true,
      mode,
      note,
      start,
      end,
      fetched: rows.length,
      upserted: recs.length,
      ms: Date.now() - t0
    }), {
      headers: {
        "Content-Type": "application/json",
        ...CORS
      }
    });
  } catch (err) {
    const msg = err?.name === "TimeoutError" ? `Metabase fetch timed out (${full ? "full" : "window"} run, ${Date.now() - t0} ms)` : String(err);
    await heartbeat(sb, "failure", Date.now() - t0, null, msg);
    return new Response(JSON.stringify({
      ok: false,
      error: msg
    }), {
      status: 500,
      headers: {
        "Content-Type": "application/json",
        ...CORS
      }
    });
  }
});
