// v6 (17 Dec 2026, item 22.7, Vamsee 17 Dec: "lock the six unused functions"): verify_jwt on
//   and service role only (no caller found; kept, not deleted). Logic unchanged from the live v5.
import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'jsr:@supabase/supabase-js@2';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
// Metabase public card UUID for the v6 combined JC query
// Override via POST body: { card_uuid: '...' }
// Or set METABASE_INCENTIVE_CARD env var
const DEFAULT_CARD_UUID = Deno.env.get('METABASE_INCENTIVE_CARD') ?? '9a4c0477-92b1-450d-93b2-6b4ccd1e3473';
const METABASE_BASE = 'http://metabaselatest-dy7gqwqrma-el.a.run.app';
const NORM_MAP = {
  'ABHISEKH KUMAR': 'ABHISHEK - SAKET',
  'ABHISHEK': 'ABHISHEK - SAKET',
  'ADITHYA NAYAK': 'ADITHYA NAHAK - HSR LAYOUT',
  'ANIL': 'ANIL - SAKET',
  'ARFATH ULLA - BANASWADI HUB': 'ARFATH ULLA - BANASWADI',
  'ASLAM PASHA - R R NAGAR': 'ASLAM PASHA - RR NAGAR',
  'ASLAM PASHA - RR NAGER': 'ASLAM PASHA - RR NAGAR',
  'BHARAT': 'BHARAT S - HOODI',
  'BHOJA': 'BHOJA LINGAYYA - R R NAGAR',
  'CHHOTE': 'CHHOTE - OKHLA',
  'CHHOTE  - OKHLA': 'CHHOTE - OKHLA',
  'DEEPAK M': 'DEEPAK M - BILEKAHALLI',
  'DHIRAJ KUMAR': 'DHIRAJ KUMAR - SAKET',
  'DHIRAJ SAKET': 'DHIRAJ KUMAR - SAKET',
  'DILEEP  - INDIRAPURAM': 'DILEEP - INDIRAPURAM',
  'FAROOQ KHAN - R R NAGAR': 'FAROOQ KHAN - RR NAGAR',
  'GANESH': 'GANESH - GURUGRAM',
  'GANESH  - GURUGRAM': 'GANESH - GURUGRAM',
  'GANGARAJ-HSR LAYOUT': 'GANGARAJ - HSR LAYOUT',
  'K VENKATESH _FATHE NAGAR': 'K VENKATESH - FATHE NAGAR',
  'LALDEEP': 'LALDEEP - BELLANDUR',
  'M AJAY': 'M AJAY KUMAR - BILEKAHALLI',
  'MAHENDRA  - INDIRAPURAM': 'MAHENDRA - INDIRAPURAM',
  'MOHAMMED FAIZAN A': 'MOHAMMED FAIZAN A - BANASWADI',
  'MOHAMMED FAIZAN A-BANASWADI': 'MOHAMMED FAIZAN A - BANASWADI',
  'MOHAN - HEBBAL': 'MOHAN - HEBBALA',
  'MONISH': 'MONISH - YESHWANTHPUR',
  'NADEEM PASHA': 'NADEEM PASHA - R R NAGAR',
  'NEERAJ  - ROHINI': 'NEERAJ - ROHINI',
  'NISHANTH': 'NISHANTH - RSA',
  'P ABHI': 'P ABHI - BILEKAHALLI',
  'PAVAN': 'PAVAN - YESHWANTHPUR',
  'PRABHU': 'PRABHU - OKHLA',
  'PRABHU  - OKHLA': 'PRABHU - OKHLA',
  'PREETHAM': 'PRITAM - OKHLA',
  'PRITAM -OKHLA': 'PRITAM - OKHLA',
  'SAIF MOIN - BANSWADI': 'SAIF MOIN - BANASWADI',
  'SAJID  - SAKET': 'SAJID - SAKET',
  'SHIVAM': 'SHIVAM - OKHLA',
  'SHIVAM  - OKHLA': 'SHIVAM - OKHLA',
  'SONU': 'SONU (hub unknown)',
  'SRUJAN': 'SRUJAN - HSR LAYOUT',
  'SUVANKAR': 'SUVANKAR MONDAL - BELLANDUR',
  'T. VENKATESH _ FATHE NAGAR': 'T VENKATESH - FATHE NAGAR',
  'VECNOCOM': 'VECMOCON',
  'VIDHYANCHAL': 'VINDHACHAL - GURUGRAM',
  'VINDHACHAL': 'VINDHACHAL - GURUGRAM',
  'VINDHACHAL  - GURUGRAM': 'VINDHACHAL - GURUGRAM',
  'YASEEN': 'YASEEN - HSR LAYOUT'
};
const EXCLUDED = [
  'FREELANCER',
  'BLANK/UNATTRIBUTED',
  'VECMOCON',
  'R&D',
  'RSA',
  'READY ASSET',
  'VAMSEE'
];
function normalizeName(raw) {
  if (!raw) return 'BLANK/UNATTRIBUTED';
  const cleaned = raw.replace(/\s+/g, ' ').trim().toUpperCase();
  return NORM_MAP[cleaned] ?? cleaned;
}
function isExcluded(name) {
  return EXCLUDED.some((ex)=>name.toUpperCase().includes(ex));
}
function getWeekStart(dateStr) {
  const d = new Date(dateStr);
  const day = d.getUTCDay(); // 0=Sun
  const diff = day === 0 ? -6 : 1 - day; // Monday
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().split('T')[0];
}
function calcPayout(eligible, threshold = 50) {
  if (eligible <= threshold) return 0;
  const a = eligible - threshold;
  let p = Math.min(a, 10) * 25;
  if (a > 10) p += Math.min(a - 10, 20) * 50;
  if (a > 30) p += Math.min(a - 30, 10) * 75;
  if (a > 40) p += (a - 40) * 100;
  return Math.min(p, 5000);
}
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
  // Allow POST (manual trigger from admin) or GET (cron)
  let cardUuid = DEFAULT_CARD_UUID;
  if (req.method === 'POST') {
    try {
      const body = await req.json();
      if (body.card_uuid) cardUuid = body.card_uuid;
    } catch  {}
  }
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  const startTime = Date.now();
  try {
    // 1. Fetch from Metabase
    console.log(`Fetching Metabase card: ${cardUuid}`);
    const metaRes = await fetch(`${METABASE_BASE}/api/public/card/${cardUuid}/query/json`, {
      headers: {
        'Content-Type': 'application/json'
      }
    });
    if (!metaRes.ok) throw new Error(`Metabase fetch failed: ${metaRes.status}`);
    const rows = await metaRes.json();
    console.log(`Fetched ${rows.length} rows from Metabase`);
    // 2. Detect schema (v5 deployment vs v6 combined JC)
    const isV6 = rows.length > 0 && 'jc_billed_date' in rows[0];
    console.log(`Schema detected: ${isV6 ? 'v6 (combined JC)' : 'v5 (deployment)'}`);
    // 3. Normalise + filter
    const batchId = crypto.randomUUID();
    const toInsert = [];
    const unresolved = new Set();
    const weeksSet = new Set();
    for (const row of rows){
      const rawName = isV6 ? row.technician_name : row.technician_name;
      const normalized = normalizeName(rawName);
      if (isExcluded(normalized)) continue;
      if (!NORM_MAP[(rawName ?? '').replace(/\s+/g, ' ').trim().toUpperCase()] && normalized !== rawName?.trim().toUpperCase()) {
      // name not in map — flag but still insert with normalized = raw
      }
      if (!Object.values(NORM_MAP).includes(normalized) && !Object.keys(NORM_MAP).includes((rawName ?? '').replace(/\s+/g, ' ').trim().toUpperCase())) {
        unresolved.add(rawName ?? '');
      }
      if (isV6) {
        const billedDate = row.jc_billed_date;
        const weekStart = getWeekStart(billedDate);
        weeksSet.add(weekStart);
        toInsert.push({
          jc_billed_date: billedDate,
          jc_billed_datetime: row.jc_billed_datetime ?? null,
          intrip: row.intrip ?? 0,
          reg_number: row.reg_number ?? null,
          bike_model: row.bike_model ?? null,
          technician_name_raw: rawName,
          technician_name: normalized,
          hub_name: row.hub_name ?? null,
          city: row.city ?? null,
          is_void: row.rr_count_3d_comeback > 0,
          first_comeback_datetime: row.first_comeback_datetime ?? null,
          week_start: weekStart,
          upload_batch_id: batchId
        });
      } else {
        // v5 schema — deployment_date based
        const depDate = row.deployment_date;
        const weekStart = row.week_start ?? getWeekStart(depDate);
        weeksSet.add(weekStart);
        toInsert.push({
          jc_billed_date: depDate,
          jc_billed_datetime: depDate ? `${depDate}T00:00:00Z` : null,
          intrip: 0,
          reg_number: row.reg_number ?? null,
          bike_model: null,
          technician_name_raw: rawName,
          technician_name: normalized,
          hub_name: row.hub_name ?? null,
          city: row.city ?? null,
          is_void: row.wt_repeat_within_3days > 0,
          first_comeback_datetime: null,
          week_start: weekStart,
          upload_batch_id: batchId
        });
      }
    }
    // 4. Upsert jc_log in chunks of 500
    let inserted = 0;
    const CHUNK = 500;
    for(let i = 0; i < toInsert.length; i += CHUNK){
      const chunk = toInsert.slice(i, i + CHUNK);
      const { error } = await supabase.from('incentive_jc_log').upsert(chunk, {
        onConflict: 'jc_billed_datetime,technician_name,reg_number',
        ignoreDuplicates: true
      });
      if (error) console.error('Upsert error:', error.message);
      else inserted += chunk.length;
    }
    console.log(`Upserted ${inserted} rows into incentive_jc_log`);
    // 5. Rebuild weekly_stats for affected weeks
    const weeksArr = Array.from(weeksSet);
    const { data: aggData, error: aggErr } = await supabase.from('incentive_jc_log').select('technician_name, hub_name, city, week_start, intrip, is_void').in('week_start', weeksArr);
    if (aggErr) throw new Error(`Aggregation query failed: ${aggErr.message}`);
    // Group by tech + week
    const statsMap = {};
    for (const r of aggData ?? []){
      const key = `${r.technician_name}__${r.week_start}`;
      if (!statsMap[key]) {
        statsMap[key] = {
          tech_name: r.technician_name,
          week_start: r.week_start,
          hub_name: r.hub_name,
          city: r.city,
          total: 0,
          intrip: 0,
          submission: 0,
          voided: 0,
          intrip_voided: 0,
          submission_voided: 0
        };
      }
      const s = statsMap[key];
      s.total++;
      if (r.intrip === 1) {
        s.intrip++;
        if (r.is_void) s.intrip_voided++;
      } else {
        s.submission++;
        if (r.is_void) s.submission_voided++;
      }
      if (r.is_void) s.voided++;
    }
    const statsRows = Object.values(statsMap).map((s)=>{
      const eligible = s.total - s.voided;
      return {
        tech_name: s.tech_name,
        week_start: s.week_start,
        hub_name: s.hub_name,
        city: s.city,
        total_jcs: s.total,
        intrip_jcs: s.intrip,
        submission_jcs: s.submission,
        voided_jcs: s.voided,
        eligible_jcs: eligible,
        payout_amount: calcPayout(eligible),
        intrip_void_rate: s.intrip > 0 ? Math.round(s.intrip_voided / s.intrip * 10000) / 100 : 0,
        submission_void_rate: s.submission > 0 ? Math.round(s.submission_voided / s.submission * 10000) / 100 : 0
      };
    });
    const { error: statsErr } = await supabase.from('incentive_weekly_stats').upsert(statsRows, {
      onConflict: 'tech_name,week_start'
    });
    if (statsErr) console.error('Stats upsert error:', statsErr.message);
    // 6. Log batch
    await supabase.from('incentive_upload_batches').insert({
      id: batchId,
      filename: `metabase-sync-${new Date().toISOString().split('T')[0]}`,
      row_count: inserted,
      weeks_covered: weeksArr.sort(),
      uploaded_by: 'cron',
      status: 'done'
    });
    const elapsed = Date.now() - startTime;
    return new Response(JSON.stringify({
      success: true,
      rows_fetched: rows.length,
      rows_inserted: inserted,
      weeks_updated: weeksArr.sort(),
      stats_rows: statsRows.length,
      unresolved_names: Array.from(unresolved),
      elapsed_ms: elapsed
    }), {
      headers: {
        'Content-Type': 'application/json'
      }
    });
  } catch (err) {
    console.error('Sync failed:', err);
    return new Response(JSON.stringify({
      success: false,
      error: String(err)
    }), {
      status: 500,
      headers: {
        'Content-Type': 'application/json'
      }
    });
  }
});
