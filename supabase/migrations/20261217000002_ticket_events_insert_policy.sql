-- 20261217000002_ticket_events_insert_policy.sql
-- QC item 22.8 (Bounce RRR/TODO.md, QC 17 Dec 2026 finding 8).
--
-- PROBLEM: policy ticket_events.authenticated_insert had WITH CHECK (true): any signed-in account could insert a
--   'completed' event for any ticket under any technician id or name, and rsa_tickets_live.effective_status then shows
--   the ticket DONE (the view takes the newest event per ticket, whoever wrote it).
--
-- WHO REALLY INSERTS (read 17 Dec 2026): only v8/rsa-tech.html postEvent(): technician_id = auth.uid(),
--   technician_name = the caller's own rsa_technicians.name (looked up by the signed-in email). rsa.html and
--   rsa-tech-sw.js only read ticket_events; edge functions use the service role (RLS does not apply).
--   All 12 rows in the table (14 to 18 Aug 2026) meet rule (a) below.
--
-- NEW RULE (mirrors rsa_tech_actions.tech_actions_insert: technician_id = (select auth.uid())):
--   (a) a field technician writes only as themself: technician_id = auth.uid(), with an ACTIVE rsa_technicians row
--       for the signed-in email (case-insensitive), and technician_name = that row's name; or
--   (b) war room: a superadmin (app_metadata.is_superadmin) or a member of a group with feature 'rsa-warroom'
--       may write for any technician.
--   Everyone else is refused. No UPDATE or DELETE policy exists, so events stay append-only for browser roles.
--
-- Dry-run 17 Dec 2026 (rolled back) as role authenticated with real request.jwt.claims: results in the commit message.

drop policy if exists authenticated_insert on public.ticket_events;
drop policy if exists ticket_events_insert_tech_or_warroom on public.ticket_events;

create policy ticket_events_insert_tech_or_warroom on public.ticket_events
  for insert to authenticated
  with check (
    (
      technician_id = (select auth.uid())
      and exists (
        select 1 from public.rsa_technicians rt
        where rt.is_active
          and lower(rt.email) = lower((select auth.jwt()) ->> 'email')
          and rt.name = ticket_events.technician_name
      )
    )
    or coalesce((((select auth.jwt()) -> 'app_metadata') ->> 'is_superadmin')::boolean, false)
    or exists (
      select 1
      from public.user_groups ug
      join public.group_features gf on gf.group_id = ug.group_id
      where ug.user_id = (select auth.uid())
        and gf.feature_key = 'rsa-warroom'
    )
  );
