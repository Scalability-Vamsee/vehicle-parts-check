// v16 (17 Dec 2026, item 22.7, Claude helper F2; Vamsee: "Add all QC pending to task list and go ahead"): verify_jwt on
//   and a caller check: service role (cron 44, Vault secret service_role_key). Sync logic unchanged from the live v15.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
const SB_URL = Deno.env.get('SUPABASE_URL');
const SB_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const RESEND = Deno.env.get('RESEND_API_KEY');
const MB_URL = 'http://metabaselatest-dy7gqwqrma-el.a.run.app';
const MB_CARD = '703fa2b6-0b00-4383-aead-9b06ae176a3b';
// Primary recipient
const ALERT_TO = 'vamsee@bounceshare.com';
// ── Caller check (item 22.7, 17 Dec 2026): verify_jwt is on (the gateway checks the signature) and the token's role
// must be service_role. pg_cron job 44 sends the Vault secret service_role_key; the public anon key gets 401. ──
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
  const sb = createClient(SB_URL, SB_KEY);
  // 1. Load fixed CC list from DB (add/remove recipients via Supabase — no deploy needed)
  const { data: fixedRows } = await sb.from('jc_alert_recipients').select('email').eq('active', true);
  const FIXED_CC = (fixedRows || []).map((r)=>r.email);
  // 2. Fetch Metabase CSV
  const mbRes = await fetch(`${MB_URL}/api/public/card/${MB_CARD}/query/csv`);
  if (!mbRes.ok) return new Response(`Metabase fetch failed: ${mbRes.status}`, {
    status: 500
  });
  const csv = await mbRes.text();
  // 3. Parse CSV - RFC 4180 compliant
  function parseCSV(text) {
    const allRows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    let i = 0;
    while(i < text.length){
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"' && text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          field += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          row.push(field);
          field = '';
        } else if (ch === '\r') {} else if (ch === '\n') {
          row.push(field);
          field = '';
          allRows.push(row);
          row = [];
        } else {
          field += ch;
        }
      }
      i++;
    }
    row.push(field);
    if (row.length > 1 || row[0] !== '') allRows.push(row);
    if (allRows.length === 0) return [];
    const hdrs = allRows[0];
    return allRows.slice(1).map((r)=>{
      const obj = {};
      hdrs.forEach((h, idx)=>{
        obj[h] = r[idx] ?? '';
      });
      return obj;
    });
  }
  const rows = parseCSV(csv);
  // 4. Filter only failure rows
  const failures = rows.filter((r)=>r.status && r.status.toLowerCase().startsWith('draft job card creation failed'));
  if (failures.length === 0) return new Response('No failures in dataset', {
    status: 200
  });
  // 5. Check which IDs already alerted
  const failureIds = failures.map((r)=>parseInt(r.id)).filter(Boolean);
  const { data: alerted } = await sb.from('jc_failure_alert_log').select('job_card_id').in('job_card_id', failureIds);
  const alertedSet = new Set((alerted || []).map((r)=>r.job_card_id));
  const newFailures = failures.filter((r)=>!alertedSet.has(parseInt(r.id)));
  if (newFailures.length === 0) return new Response('No new failures to alert', {
    status: 200
  });
  // 6. Look up hub-specific HM/SM emails by hub_name
  const affectedHubNames = [
    ...new Set(newFailures.map((r)=>r.hub_name).filter(Boolean))
  ];
  let hubCC = [];
  if (affectedHubNames.length > 0) {
    const { data: contacts } = await sb.from('hub_contacts').select('hub_name, hm_email, sm_email').in('hub_name', affectedHubNames);
    hubCC = (contacts || []).flatMap((c)=>[
        c.hm_email,
        c.sm_email
      ].filter(Boolean));
  }
  const allCC = [
    ...FIXED_CC,
    ...hubCC
  ];
  // 7. Build email
  const fmtTime = (ts)=>{
    try {
      return new Date(ts).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch  {
      return ts;
    }
  };
  const tableRows = newFailures.map((r)=>`
    <tr style="background:${r.intrip === 'true' ? '#FEF2F2' : '#fff'}">
      <td>${r.id}</td>
      <td><b>${r.reg_number}</b></td>
      <td>${r.chassis_number || '-'}</td>
      <td>${r.odo_km ? Number(r.odo_km).toLocaleString() + ' km' : '-'}</td>
      <td>${r.hub_name || r.hub_id || '-'}</td>
      <td style="color:${r.intrip === 'true' ? '#DC2626' : '#374151'};font-weight:${r.intrip === 'true' ? '700' : '400'}">
        ${r.intrip === 'true' ? 'RUNNING REPAIR' : 'GENERAL SERVICES (Repossessed)'}
      </td>
      <td>${r.status.replace('draft job card creation failed :', '')}</td>
      <td>${fmtTime(r.created_at)}</td>
    </tr>`).join('');
  const intripCount = newFailures.filter((r)=>r.intrip === 'true').length;
  const subjectPrefix = intripCount > 0 ? `${intripCount} running repair - ` : '';
  const html = `
    <div style="font-family:sans-serif;max-width:900px">
      <h2 style="color:#DC2626">Draft JC Creation Failures - ${newFailures.length} new</h2>
      ${intripCount > 0 ? `<p style="color:#DC2626;font-weight:700">${intripCount} failure(s) are for running repair bikes - immediate attention needed.</p>` : ''}
      <table border="1" cellpadding="8" style="border-collapse:collapse;font-size:13px;width:100%">
        <tr style="background:#F3F4F6">
          <th>JC ID</th><th>Reg</th><th>Chassis</th><th>Odo</th>
          <th>Hub</th><th>Type</th><th>Failure Reason</th><th>Time (IST)</th>
        </tr>
        ${tableRows}
      </table>
      <p style="font-size:11px;color:#9CA3AF;margin-top:16px">
        FleetPro - jc-failure-alert - runs every 10 min
      </p>
    </div>`;
  // 8. Send email
  const emailRes = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: 'FleetPro Alerts <alerts@bounceops.online>',
      to: ALERT_TO,
      cc: allCC,
      subject: `${subjectPrefix}${newFailures.length} JC creation failure${newFailures.length > 1 ? 's' : ''} - ${new Date().toLocaleDateString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: 'numeric',
        month: 'short'
      })}`,
      html
    })
  });
  if (!emailRes.ok) {
    const err = await emailRes.text();
    return new Response(`Resend failed: ${err}`, {
      status: 500
    });
  }
  // 9. Log alerted IDs
  await sb.from('jc_failure_alert_log').insert(newFailures.map((r)=>({
      job_card_id: parseInt(r.id),
      status: r.status
    })));
  return new Response(`Alerted: ${newFailures.length} failures (${intripCount} running repair) - CC: ${allCC.join(', ')}`, {
    status: 200
  });
});
