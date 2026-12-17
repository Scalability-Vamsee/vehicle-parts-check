-- ============================================================
-- FLEETPRO — CRON JOB DEFINITIONS
-- Captured: 2026-06-11
-- ============================================================
-- Replace <SERVICE_ROLE_KEY> and <ANON_KEY> with actual values
-- from Supabase dashboard → Project Settings → API.
-- ⚠️  Never commit real keys to git.
-- ============================================================
-- To apply on a new project:
--   Run each SELECT cron.schedule(...) in the Supabase SQL editor.
-- To view current jobs on live project:
--   SELECT jobid, jobname, schedule, active FROM cron.job ORDER BY jobid;
-- ============================================================

-- JOB 1: metabase-hourly-sync (vehicle_parts_check_flag)
-- Calls metabase-sync edge fn every hour at :00
SELECT cron.schedule(
  'metabase-hourly-sync',
  '0 * * * *',
  $$
    SELECT net.http_post(
      url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/metabase-sync',
      headers := jsonb_build_object(
        'Content-Type',  'application/json',
        'Authorization', 'Bearer <SERVICE_ROLE_KEY>'
      ),
      timeout_milliseconds := 5000
    );
  $$
);

-- JOB 2: OOS_QUEUE-hourly (oos_work_queue)
-- Calls OOS_QUEUE edge fn every hour at :05
SELECT cron.schedule(
  'OOS_QUEUE-hourly',
  '5 * * * *',
  $$
    SELECT net.http_post(
      url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/OOS_QUEUE',
      headers := jsonb_build_object(
        'Content-Type',  'application/json',
        'Authorization', 'Bearer <SERVICE_ROLE_KEY>'
      ),
      timeout_milliseconds := 30000
    );
  $$
);

-- JOB 6: refresh-deployment-cache (deployment_queue_cache + pending_bookings_cache)
-- Every 15 min, no auth (verify_jwt=false on the fn)
SELECT cron.schedule(
  'refresh-deployment-cache',
  '*/15 * * * *',
  $$
    SELECT net.http_post(
      url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/refresh-deployment-cache',
      headers := '{"Content-Type":"application/json"}'::jsonb,
      body    := '{}'::jsonb
    );
  $$
);

-- JOB 7: jc-history-daily-sync (jc_history)
-- Daily at 20:30 UTC (02:00 IST)
SELECT cron.schedule(
  'jc-history-daily-sync',
  '30 20 * * *',
  $$
    SELECT net.http_post(
      url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/jc-history-sync',
      headers := jsonb_build_object(
        'Content-Type',  'application/json',
        'Authorization', 'Bearer <SERVICE_ROLE_KEY>'
      ),
      timeout_milliseconds := 60000
    );
  $$
);

-- JOB 9: fw-map-rider-sync (bike_rider_cache)
-- Every hour at :00 (verify_jwt=false — no auth header needed)
SELECT cron.schedule(
  'fw-map-rider-sync-10min',
  '0 * * * *',
  $$
    SELECT net.http_post(
      url  := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/fw-map-rider-sync',
      body := '{}'::jsonb
    );
  $$
);

-- JOB 10: fw-sheet-sync-15min (fw_pending_cache)
-- Every 15 min. Uses anon key because verify_jwt=true on this fn.
SELECT cron.schedule(
  'fw-sheet-sync-15min',
  '*/15 * * * *',
  $$
    SELECT net.http_post(
      url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/fw-sheet-sync',
      headers := jsonb_build_object(
        'Content-Type',  'application/json',
        'Authorization', 'Bearer <ANON_KEY>',
        'apikey',        '<ANON_KEY>'
      ),
      body    := '{}'::jsonb
    );
  $$
);

-- JOB 11: bike-location-sync-5min (bike_location_cache)
-- Every hour at :00 (no auth, verify_jwt=false)
-- NOTE: name says "5min" but schedule is hourly — matches actual cadence in prod
SELECT cron.schedule(
  'bike-location-sync-5min',
  '0 * * * *',
  $$
    SELECT net.http_post(
      url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/bike-location-sync',
      headers := '{"Content-Type":"application/json"}'::jsonb,
      body    := '{}'::jsonb
    );
  $$
);

-- JOB 13: rsa-ticket-sync-2min (rsa_tickets_cache + location trails)
-- Every 2 min. verify_jwt=false — no auth header needed.
-- ⚠️  The live prod job had over-escaped headers causing failures.
--     This version uses correct escaping.
SELECT cron.schedule(
  'rsa-ticket-sync-2min',
  '*/2 * * * *',
  $$
    SELECT net.http_post(
      url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/rsa-ticket-sync',
      headers := '{"Content-Type":"application/json"}'::jsonb,
      body    := '{}'::jsonb
    );
  $$
);

-- JOB 14: rsa-team-track-2min (rsa_team_locations)
-- Pure SQL — no edge fn. Appends Nishanth/Pavan GPS from bike_location_cache.
SELECT cron.schedule(
  'rsa-team-track-2min',
  '*/2 * * * *',
  $$
    INSERT INTO rsa_team_locations (name, chassis, reg_number, lat, lng, synced_at)
    SELECT
      CASE b.chassis_number
        WHEN 'P6EBE1JYK25000288' THEN 'Nishanth'
        WHEN 'P6EBE1JYK25000072' THEN 'Pavan'
      END,
      b.chassis_number,
      CASE b.chassis_number
        WHEN 'P6EBE1JYK25000288' THEN 'KA05AR5056'
        WHEN 'P6EBE1JYK25000072' THEN 'KA05AR3238'
      END,
      b.lat, b.lng, now()
    FROM bike_location_cache b
    WHERE b.chassis_number IN ('P6EBE1JYK25000288', 'P6EBE1JYK25000072')
      AND b.lat IS NOT NULL AND b.lng IS NOT NULL;
  $$
);

-- ============================================================
-- SUMMARY
-- ============================================================
-- jobid | name                      | schedule     | notes
-- ------+---------------------------+--------------+--------
--   1   | metabase-hourly-sync      | 0 * * * *    | vehicle_parts_check_flag
--   2   | OOS_QUEUE-hourly          | 5 * * * *    | oos_work_queue
--   6   | refresh-deployment-cache  | */15 * * * * | deployment + pending_bookings caches
--   7   | jc-history-daily-sync     | 30 20 * * *  | jc_history (02:00 IST)
--   9   | fw-map-rider-sync-10min   | 0 * * * *    | bike_rider_cache (hourly)
--  10   | fw-sheet-sync-15min       | */15 * * * * | fw_pending_cache (anon key)
--  11   | bike-location-sync-5min   | 0 * * * *    | bike_location_cache (hourly in prod)
--  13   | rsa-ticket-sync-2min      | */2 * * * *  | rsa_tickets_cache + trails
--  14   | rsa-team-track-2min              | */2 * * * *  | rsa_team_locations (pure SQL)
--  16   | health-egress-daily              | 0 3 * * *    | DB + egress alert (03:00 UTC / 08:30 IST)
--  17   | rsa-ticket-sync-2min (recreated) | */2 * * * *  | replaced job 13 (header fix)
--  18   | create_monthly_location_partitions | 0 0 25 * * | pre-creates next month's location partitions
--  19   | archive-old-location-partitions  | 0 2 1 * *    | archives + drops partitions >90 days
--  37   | incentive-nudge-daily            | 30 2,14 * * *| personalized email nudge to techs (08:00 + 20:00 IST)

-- ============================================================
-- Task 5.6: Daily health + egress check (08:30 IST = 03:00 UTC)
-- Calls health-check edge fn; fn emails if DB unhealthy OR egress > 70%
-- Requires: MGMT_TOKEN secret in edge fn secrets
-- ============================================================
SELECT cron.schedule(
  'health-egress-daily',
  '0 3 * * *',
  $$
    SELECT net.http_get(
      url := (SELECT 'https://' || (SELECT value FROM vault.secrets WHERE name = 'project_url') || '/functions/v1/health-check')
    );
  $$
);
-- Simpler alternative if vault not set up — paste your project URL directly:
-- url := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/health-check'

-- ============================================================
-- JOB 37: incentive-nudge-daily (08:00 IST = 02:30 UTC)
-- Daily personalized email to active technicians showing their
-- JC count, earnings, tier, and nudge to next tier.
-- Fires twice: 08:00 IST (02:30 UTC) + 20:00 IST (14:30 UTC).
-- verify_jwt=false — uses anon key only.
-- Requires: RESEND_API_KEY + NUDGE_FROM_EMAIL in edge fn secrets.
-- bounceops.online domain must be verified in Resend.
-- ============================================================
SELECT cron.schedule(
  'incentive-nudge-daily',
  '30 2,14 * * *',
  $$
  SELECT net.http_post(
    url    := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/incentive-nudge',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', '<ANON_KEY>'
    ),
    body   := '{}'::jsonb
  );
  $$
);
--  15  | health-egress-daily       | 0 3 * * *    | DB + egress alert (03:00 UTC / 08:30 IST)

-- ============================================================
-- TRACE & HUNTER — Cron Jobs
-- ============================================================
-- These three edge functions use verify_jwt=false.
-- Crons use service-role Authorization header as a best-practice
-- guard against accidental unauthenticated triggers.
--
-- 6 PM IST sequence (staggered to ensure Step 0 finishes first):
--   12:30 UTC → recovery-blocked-sync  (Step 0: Google Sheet → blocked list)
--   12:35 UTC → zone-cluster           (Step 1: k-means + assignment)
-- ============================================================

-- RETIRED 17 Dec 2026: jobs T1 to T3 below (ids 22, 23, 24) were unscheduled at 01:00 IST
-- (Trace & Hunter sunset). Kept here as a record only; do not re-run this block.
-- To restore one, write a new job that reads the Vault secret service_role_key.

-- JOB T1: recovery-ticket-sync (every 5 min)
-- Opens new tickets from Q1; reconciles open tickets via Q2.
-- verify_jwt=false on the edge fn.
SELECT cron.schedule(
  'recovery-ticket-sync-5min',
  '*/5 * * * *',
  $$
    SELECT net.http_post(
      url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/recovery-ticket-sync',
      headers := jsonb_build_object(
        'Content-Type',  'application/json',
        'Authorization', 'Bearer <SERVICE_ROLE_KEY>'
      ),
      body    := '{}'::jsonb,
      timeout_milliseconds := 60000
    );
  $$
);

-- JOB T2: recovery-blocked-sync (6 PM IST = 12:30 UTC)
-- Step 0: full-replace recovery_blocked_vehicles from Google Sheet.
-- Fail-safe: if Sheet unreachable, keeps existing table.
SELECT cron.schedule(
  'recovery-blocked-sync-daily',
  '30 12 * * *',
  $$
    SELECT net.http_post(
      url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/recovery-blocked-sync',
      headers := jsonb_build_object(
        'Content-Type',  'application/json',
        'Authorization', 'Bearer <SERVICE_ROLE_KEY>'
      ),
      body    := '{}'::jsonb,
      timeout_milliseconds := 60000
    );
  $$
);

-- JOB T3: zone-cluster (6:05 PM IST = 12:35 UTC, 5 min after blocked-sync)
-- Step 1: per-city balanced k-means, NE/NW/SE/SW labeling,
--         hunter assignment, upsert zone_configs, update recovery_tickets.
SELECT cron.schedule(
  'zone-cluster-daily',
  '35 12 * * *',
  $$
    SELECT net.http_post(
      url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/zone-cluster',
      headers := jsonb_build_object(
        'Content-Type',  'application/json',
        'Authorization', 'Bearer <SERVICE_ROLE_KEY>'
      ),
      body    := '{}'::jsonb,
      timeout_milliseconds := 120000
    );
  $$
);

-- SUMMARY (Trace & Hunter additions):
--   T1 | recovery-ticket-sync-5min  | */5 * * * *  | Q1 new tickets + Q2 reconciliation
--   T2 | recovery-blocked-sync-daily | 30 12 * * * | blocked list sync (6 PM IST Step 0)
--   T3 | zone-cluster-daily         | 35 12 * * *  | k-means clustering (6:05 PM IST Step 1)

-- ============================================================
-- Task 2.7: Archive old location partitions to Supabase Storage
-- 1st of each month at 02:00 UTC (07:30 IST)
-- Finds rsa_ticket_locations + rsa_team_locations partitions >90 days old,
-- calls archive-location-partition edge fn per partition.
-- Edge fn: exports as Arrow IPC (.arrow) to location-archives bucket, then drops partition.
--
-- ⚠️  One-time setup required:
--   1. Supabase dashboard → Edge Functions → Secrets → Add:
--      ARCHIVE_CRON_SECRET = <generate a random token, e.g. openssl rand -hex 32>
--   2. Run in SQL editor:
--      ALTER DATABASE postgres SET app.archive_cron_secret = '<same token>';
-- ============================================================
SELECT cron.schedule(
  'archive-old-location-partitions',
  '0 2 1 * *',
  $$SELECT public.schedule_partition_archival()$$
);
--  19  | archive-old-location-partitions | 0 2 1 * *  | location partition archival (02:00 UTC / 07:30 IST)

-- ============================================================
-- JOB 20: jc-approval-sync (every 5 min)
-- Rebuilds jc_approval_status + diffs jc_approval_alerts from the Manual JC
-- Approval Check query (sql/rrr/RRR_Manual_JC_Approval_Check.sql).
-- Powers fleetpro/v8/jc-approval.html + the Alert Centre.
-- ============================================================
SELECT cron.schedule(
  'jc-approval-sync-5min',
  '*/5 * * * *',
  $$
    SELECT net.http_post(
      url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/jc-approval-sync',
      headers := jsonb_build_object(
        'Content-Type',  'application/json',
        'Authorization', 'Bearer <SERVICE_ROLE_KEY>'
      ),
      body    := '{}'::jsonb,
      timeout_milliseconds := 60000
    );
  $$
);
--  20  | jc-approval-sync-5min     | */5 * * * *  | jc_approval_status + alerts (every 5 min)

-- ============================================================
-- TECHNICIAN INCENTIVE PORTAL — Cron Jobs (added 2026-06-27)
-- Edge fn: sync-incentive-data (v16, verify_jwt=false)
-- Replaces old incentive-metabase-sync-daily (job 29, called old fn v1).
--
-- Two crons:
--   JOB I1: Daily data sync — pulls Metabase card, upserts incentive_jc_log,
--            rebuilds incentive_weekly_stats. freeze_completed_weeks() runs
--            but gates itself: only freezes on Thursdays at/after noon IST.
--   JOB I2: Thursday noon IST dedicated trigger (06:30 UTC) — ensures freeze
--            + weekly rebuild fires even if daily sync timing drifts.
--            Both crons call the same fn; freeze RPC is idempotent.
-- ============================================================

-- JOB I1: incentive-sync-daily (02:30 UTC = 08:00 IST daily)
SELECT cron.schedule(
  'incentive-sync-daily',
  '30 2 * * *',
  $$
    SELECT net.http_post(
      url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/sync-incentive-data',
      headers := jsonb_build_object('Content-Type', 'application/json'),
      body    := '{}'::jsonb,
      timeout_milliseconds := 120000
    );
  $$
);

-- JOB I2: incentive-freeze-thursday-noon (06:30 UTC = 12:00 IST every Thursday)
-- Dedicated freeze trigger — freeze_completed_weeks() gates on Thu noon IST internally.
SELECT cron.schedule(
  'incentive-freeze-thursday-noon',
  '30 6 * * 4',
  $$
    SELECT net.http_post(
      url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/sync-incentive-data',
      headers := jsonb_build_object('Content-Type', 'application/json'),
      body    := '{}'::jsonb,
      timeout_milliseconds := 120000
    );
  $$
);

-- SUMMARY (Incentive Portal additions):
--   I1 | incentive-sync-daily           | 30 2 * * *   | daily data pull + conditional freeze (08:00 IST)
--   I2 | incentive-freeze-thursday-noon | 30 6 * * 4   | dedicated Thu noon IST freeze trigger

-- ============================================================
-- JOB 36: sync-hr-employees-daily (18:30 UTC = 00:00 IST daily)
-- Reads Sheet1 → upserts hr_employees
-- Reads Nomenclature Map (gid 572681529) → upserts incentive_technicians + jc_name_aliases
--   jc_name_aliases: normalizeJcName(jc_raw) → employee_id (SSOT for Layer 3 resolution)
--   Added jc_name_aliases block 2026-07-15.
-- Sheet: 1BQLXsYQS2KfFS9MRkQWQMBgUH9kr5TizmhyB4r2hbRU (public, anyone with link)
-- Skips rows where Status = "Not a person"
-- ============================================================
SELECT cron.schedule(
  'sync-hr-employees-daily',
  '30 18 * * *',
  $$
    SELECT net.http_post(
      url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/sync-hr-employees',
      headers := '{"Content-Type":"application/json"}'::jsonb,
      body    := '{}'::jsonb,
      timeout_milliseconds := 60000
    );
  $$
);
--  36  | sync-hr-employees-daily | 30 18 * * * | hr_employees + incentive_technicians + jc_name_aliases (00:00 IST)

-- ============================================================
-- 2026-12-17 (item 22.7, Claude helper F2; Vamsee: "Add all QC pending to task list and go ahead"):
-- 13 jobs now send the Vault secret service_role_key (read at run time; no key in the job or in this file).
-- Before: jobs 30, 31, 33, 42, 47 sent no token; 44, 104, 105 the public anon key; 17, 36, 39, 117, 118 an inline
-- service role key. The functions they call now have verify_jwt on and accept only a service_role token (plus, for
-- bike-location-sync, jc-history-sync and rsa-ticket-sync, a signed-in user with the page's feature).
-- Schedules, URLs, bodies and timeouts unchanged (the apikey header of 33 and 42 is dropped: not needed).
-- Same pattern as Bounce sql/rrr_server/72_cron_service_role_for_checked_functions.sql. Never copy a live job's command.
-- ============================================================

-- JOB 17: rsa-ticket-sync-2min (*/2 * * * *) -> rsa-ticket-sync
select cron.alter_job(
  job_id  := 17,
  command := $cmd$select net.http_post(
    url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/rsa-ticket-sync',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
    body    := '{}'::jsonb)$cmd$
);

-- JOB 30: jc-booking-sync (*/15 * * * *) -> jc-booking-sync
select cron.alter_job(
  job_id  := 30,
  command := $cmd$select net.http_post(
    url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/jc-booking-sync',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
    body    := '{}'::jsonb)$cmd$
);

-- JOB 31: jc-ops-sync (4-59/5 * * * *) -> jc-ops-sync
select cron.alter_job(
  job_id  := 31,
  command := $cmd$select net.http_post(
    url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/jc-ops-sync',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
    body    := '{}'::jsonb)$cmd$
);

-- JOB 33: hub-location-sync-daily (30 0 * * *) -> hub-location-sync
select cron.alter_job(
  job_id  := 33,
  command := $cmd$select net.http_post(
    url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/hub-location-sync',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
    body    := '{}'::jsonb)$cmd$
);

-- JOB 36: sync-hr-employees-daily (30 18 * * *) -> sync-hr-employees
select cron.alter_job(
  job_id  := 36,
  command := $cmd$select net.http_post(
    url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/sync-hr-employees',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
    body    := '{}'::jsonb,
    timeout_milliseconds := 60000)$cmd$
);

-- JOB 39: bike-location-sync-5min (*/5 * * * *) -> bike-location-sync
select cron.alter_job(
  job_id  := 39,
  command := $cmd$select net.http_post(
    url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/bike-location-sync',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
    body    := '{}'::jsonb)$cmd$
);

-- JOB 42: rfd-check-sync-2h (1-59/5 * * * *) -> rfd-check-sync
select cron.alter_job(
  job_id  := 42,
  command := $cmd$select net.http_post(
    url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/rfd-check-sync',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
    body    := '{}'::jsonb)$cmd$
);

-- JOB 44: jc-failure-alert-10m (*/10 * * * *) -> jc-failure-alert
select cron.alter_job(
  job_id  := 44,
  command := $cmd$select net.http_post(
    url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/jc-failure-alert',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
    body    := '{}'::jsonb)$cmd$
);

-- JOB 47: indofast-station-sync-daily (30 2 * * *) -> indofast-station-sync
select cron.alter_job(
  job_id  := 47,
  command := $cmd$select net.http_post(
    url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/indofast-station-sync',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
    body    := '{}'::jsonb)$cmd$
);

-- JOB 104: jc-history-sync-recent-30d (15 */3 * * *) -> jc-history-sync
select cron.alter_job(
  job_id  := 104,
  command := $cmd$select net.http_post(
    url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/jc-history-sync?start_offset_days=0&end_offset_days=30',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
    body    := '{}'::jsonb,
    timeout_milliseconds := 120000)$cmd$
);

-- JOB 105: jc-history-sync-older-30-60d (45 */3 * * *) -> jc-history-sync
select cron.alter_job(
  job_id  := 105,
  command := $cmd$select net.http_post(
    url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/jc-history-sync?start_offset_days=30&end_offset_days=60',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
    body    := '{}'::jsonb,
    timeout_milliseconds := 120000)$cmd$
);

-- JOB 117: rsa-raw-sync-15min (*/15 * * * *) -> rsa-raw-sync
select cron.alter_job(
  job_id  := 117,
  command := $cmd$select net.http_post(
    url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/rsa-raw-sync',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
    body    := '{}'::jsonb,
    timeout_milliseconds := 170000)$cmd$
);

-- JOB 118: rsa-raw-sync-nightly-full (30 21 * * *) -> rsa-raw-sync
select cron.alter_job(
  job_id  := 118,
  command := $cmd$select net.http_post(
    url     := 'https://clkfvmmlgwcvntxnolsv.supabase.co/functions/v1/rsa-raw-sync',
    headers := jsonb_build_object('Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key')),
    body    := '{"full": true}'::jsonb,
    timeout_milliseconds := 170000)$cmd$
);
