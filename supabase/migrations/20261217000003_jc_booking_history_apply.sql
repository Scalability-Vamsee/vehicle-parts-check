-- 2026-12-17: jc_booking_history_apply / jc_booking_history_trim: write path for jc-booking-sync v7 (item 22.19).
-- Vamsee 17 Dec 2026: "Add all QC pending to task list and go ahead". Applied by Claude (helper F2) after a dry run.
--
-- Why: jc-booking-sync had not succeeded since 16 Oct 2026. Card c1efbecd now returns about 501,000 bookings (43 MB CSV,
-- Sep to Dec 2026, read 17 Dec 12:25 IST); v6 held the whole CSV in memory and ran out ("Memory limit exceeded" on every
-- run in the function logs), then would have deleted and re-inserted the whole table every 15 minutes.
-- The only reader is v8/jc-approval.html (booking panel: newest 8 bookings of a bike, order by id desc limit 8), so v7
-- keeps the newest 8 bookings per plate (about 115,000 rows) and writes through these two functions:
--   * jc_booking_history_apply(p_rows): rows as JSON arrays [id, reg_number, bike_id, status, booking_started_at_ist,
--     booking_ended_at_ist, created_for_bike_change, intrip_dues]; inserts new ids and updates a row only when a value
--     changed (unchanged rows are not rewritten, so a run writes a few hundred rows, not 115,000). Returns rows written.
--   * jc_booking_history_trim(p_keep): deletes rows whose id is not in p_keep (bookings that dropped out of the newest 8).
--     Refuses fewer than 50,000 ids, so a short or broken card cannot empty the table. Returns rows deleted.
-- Only the service role may run them (the edge function); security invoker, so table grants and RLS still apply.
--
-- Rollback: redeploy jc-booking-sync v6 (source saved outside the repo; it fails on memory as before) and
--   drop function public.jc_booking_history_apply(jsonb); drop function public.jc_booking_history_trim(bigint[]);

create or replace function public.jc_booking_history_apply(p_rows jsonb)
returns integer
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  n int;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'jc_booking_history_apply: p_rows must be a JSON array of row arrays';
  end if;
  with src as (
    select distinct on (id) *
    from (
      select (r->>0)::bigint as id, r->>1 as reg_number, (r->>2)::bigint as bike_id, r->>3 as status,
             r->>4 as booking_started_at_ist, r->>5 as booking_ended_at_ist, r->>6 as created_for_bike_change,
             r->>7 as intrip_dues
      from jsonb_array_elements(p_rows) as r
    ) s
    where id is not null and reg_number is not null
    order by id
  )
  insert into public.jc_booking_history as t
    (id, reg_number, bike_id, status, booking_started_at_ist, booking_ended_at_ist, created_for_bike_change, intrip_dues, synced_at)
  select id, reg_number, bike_id, status, booking_started_at_ist, booking_ended_at_ist, created_for_bike_change, intrip_dues, now()
  from src
  on conflict (id) do update set
    reg_number = excluded.reg_number,
    bike_id = excluded.bike_id,
    status = excluded.status,
    booking_started_at_ist = excluded.booking_started_at_ist,
    booking_ended_at_ist = excluded.booking_ended_at_ist,
    created_for_bike_change = excluded.created_for_bike_change,
    intrip_dues = excluded.intrip_dues,
    synced_at = excluded.synced_at
  where (t.reg_number, t.bike_id, t.status, t.booking_started_at_ist, t.booking_ended_at_ist, t.created_for_bike_change, t.intrip_dues)
        is distinct from
        (excluded.reg_number, excluded.bike_id, excluded.status, excluded.booking_started_at_ist, excluded.booking_ended_at_ist,
         excluded.created_for_bike_change, excluded.intrip_dues);
  get diagnostics n = row_count;
  return n;
end;
$$;

create or replace function public.jc_booking_history_trim(p_keep bigint[])
returns integer
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  n int;
begin
  if p_keep is null or cardinality(p_keep) < 50000 then
    raise exception 'jc_booking_history_trim: refusing to trim with % ids (minimum 50,000)', coalesce(cardinality(p_keep), 0);
  end if;
  delete from public.jc_booking_history t
  where not exists (select 1 from unnest(p_keep) as k(id) where k.id = t.id);
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.jc_booking_history_apply(jsonb) from public, anon, authenticated;
revoke all on function public.jc_booking_history_trim(bigint[]) from public, anon, authenticated;
grant execute on function public.jc_booking_history_apply(jsonb) to service_role;
grant execute on function public.jc_booking_history_trim(bigint[]) to service_role;
