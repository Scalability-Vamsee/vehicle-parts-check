// psi-read (30 Nov 2026): FleetPro page -> Shivani's Tyre PSI reader on Google Cloud Run -> answer saved in tyre_psi_reads.
// Keeps the reader's API key off the page (the FleetPro repo is public): the key and the reader address live only in
// this function's secrets PSI_API_KEY and PSI_READER_URL.
// Caller: a signed-in FleetPro user with feature 'psi-test' (group "Tyre PSI test") or a superadmin. verify_jwt = true.
// Request:  POST ?hub=&vehicle=&tyre=&attempt=&check_id=&source=   body = the photo bytes (image/jpeg or image/png)
// Answer:   the reader's JSON (status READ / RETAKE, psi, reading, unit, message, reason, seconds) + saved_id.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const ORIGINS = ["https://www.bounceops.info", "https://bounceops.info", "https://bounceops.online", "https://www.bounceops.online"];
const MAX_BYTES = 15 * 1024 * 1024;

function cors(origin: string) {
  return {
    "Access-Control-Allow-Origin": ORIGINS.includes(origin) ? origin : ORIGINS[0],
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  };
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin") ?? "";
  const json = (status: number, obj: unknown) =>
    new Response(JSON.stringify(obj), { status, headers: { ...cors(origin), "Content-Type": "application/json" } });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
  if (req.method !== "POST") return json(405, { error: "POST the photo" });

  const readerUrl = (Deno.env.get("PSI_READER_URL") ?? "").replace(/\/+$/, "");
  const apiKey = Deno.env.get("PSI_API_KEY") ?? "";
  if (!readerUrl || !apiKey) return json(503, { error: "reader not configured yet (PSI_READER_URL / PSI_API_KEY)" });

  // Who is calling: a real signed-in user (the public anon key also passes verify_jwt, so check the user).
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: who, error: whoErr } = await admin.auth.getUser(token);
  const user = who?.user;
  if (whoErr || !user) return json(401, { error: "sign in first" });
  const sa = (user.app_metadata ?? {}).is_superadmin;
  if (!(sa === true || sa === "true")) {
    const { data: groups } = await admin.from("user_groups").select("group_id").eq("user_id", user.id);
    const ids = (groups ?? []).map((g: { group_id: string }) => g.group_id);
    const { count } = ids.length
      ? await admin.from("group_features").select("id", { count: "exact", head: true })
          .in("group_id", ids).eq("feature_key", "psi-test")
      : { count: 0 };
    if (!count) return json(403, { error: "no access to the Tyre PSI test (feature psi-test)" });
  }

  // The photo
  const photo = new Uint8Array(await req.arrayBuffer());
  if (!photo.length || photo.length > MAX_BYTES) return json(400, { error: "send the photo (at most 15 MB)" });
  const ctype = (req.headers.get("content-type") ?? "").toLowerCase();
  const p = new URL(req.url).searchParams;
  const hub = (p.get("hub") ?? "").slice(0, 80);
  const int = (v: string | null) => (v && /^\d+$/.test(v) ? Number(v) : null);

  // Ask the reader (a cold start on Cloud Run can take ~30 s, so wait up to 100 s)
  let ans: Record<string, unknown>;
  try {
    const r = await fetch(`${readerUrl}/read?hub=${encodeURIComponent(hub)}`, {
      method: "POST",
      headers: { "X-API-Key": apiKey, "Content-Type": ctype.startsWith("image/") ? ctype : "image/jpeg" },
      body: photo,
      signal: AbortSignal.timeout(100_000),
    });
    const text = await r.text();
    if (!r.ok) return json(502, { error: `reader answered HTTP ${r.status}`, detail: text.slice(0, 300) });
    ans = JSON.parse(text);
  } catch (e) {
    return json(504, { error: `reader not reachable: ${String(e).slice(0, 200)}` });
  }

  // Save the answer (the photo itself is not stored in the test)
  const row = {
    check_id: int(p.get("check_id")),
    vehicle: (p.get("vehicle") ?? "").toUpperCase().replace(/\s+/g, "").slice(0, 20) || null,
    tyre: (p.get("tyre") ?? "").slice(0, 10) || null,
    hub: hub || null,
    photo_path: null,
    status: ans.status ?? null,
    psi: ans.psi ?? null,
    reading: ans.reading ?? null,
    unit: ans.unit ?? null,
    reason: ans.reason ?? null,
    attempt: int(p.get("attempt")),
    created_by: user.id,
    seconds: ans.seconds ?? null,
    source: (p.get("source") ?? "fleetpro-staging-test").slice(0, 40),
  };
  const { data: saved, error: saveErr } = await admin.from("tyre_psi_reads").insert(row).select("id").single();
  return json(200, { ...ans, saved_id: saved?.id ?? null, save_error: saveErr?.message ?? null });
});
