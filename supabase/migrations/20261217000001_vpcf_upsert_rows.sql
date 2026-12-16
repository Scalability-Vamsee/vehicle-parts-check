-- 2026-12-17: vpcf_upsert_rows: compact write path for metabase-sync (v41).
--
-- Why: metabase-sync (Sheet 9 -> vehicle_parts_check_flag) sent every row as a JSON
-- object with 101 keys (52.7 MB of JSON per run for 15,747 bikes). Each hourly run hit the
-- edge runtime's 2 s CPU limit after 24 to 25 of 32 batches (logs 16 Dec: "CPU Time
-- exceeded"), so about 3,000 to 3,700 bikes were never refreshed and no heartbeat was
-- written (PRODUCTIZATION-TASKS PM4).
-- Now the function sends the column list once plus each row as a JSON array of values
-- (about 9x less data), and this function upserts them. Same semantics as the PostgREST
-- upsert it replaces: insert new bikes, update only the columns sent (DIU, IoT glue and
-- MCU firmware columns, owned by other syncs, are never sent and stay untouched).
--
-- Rollback: redeploy metabase-sync v40 (source saved outside the repo) and
--   drop function public.vpcf_upsert_rows(text[], jsonb);

create or replace function public.vpcf_upsert_rows(p_cols text[], p_rows jsonb)
returns integer
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_cols    text;
  v_sel     text;
  v_upd     text;
  v_matched int;
  n         int;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'vpcf_upsert_rows: p_rows must be a JSON array of row arrays';
  end if;
  if p_cols is null or not ('bike_id' = any(p_cols)) or 'id' = any(p_cols) then
    raise exception 'vpcf_upsert_rows: p_cols must include bike_id and must not include id';
  end if;

  -- Column list, typed select list and update list, in the order the caller sent.
  select string_agg(format('%I', a.attname), ', ' order by u.i),
         string_agg(format('(t.r->>%s)::%s', u.i - 1, format_type(a.atttypid, a.atttypmod)), ', ' order by u.i),
         string_agg(format('%I = excluded.%I', a.attname, a.attname), ', ' order by u.i)
           filter (where a.attname <> 'bike_id'),
         count(*)
    into v_cols, v_sel, v_upd, v_matched
    from unnest(p_cols) with ordinality as u(c, i)
    join pg_attribute a
      on a.attrelid = 'public.vehicle_parts_check_flag'::regclass
     and a.attname = u.c and a.attnum > 0 and not a.attisdropped;

  if v_matched <> cardinality(p_cols) then
    raise exception 'vpcf_upsert_rows: % of % columns are not in vehicle_parts_check_flag',
      cardinality(p_cols) - v_matched, cardinality(p_cols);
  end if;

  execute format(
    'insert into public.vehicle_parts_check_flag (%s) select %s from jsonb_array_elements($1) as t(r) '
    'on conflict (bike_id) do update set %s',
    v_cols, v_sel, v_upd)
  using p_rows;
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.vpcf_upsert_rows(text[], jsonb) from public, anon, authenticated;
grant execute on function public.vpcf_upsert_rows(text[], jsonb) to service_role;
