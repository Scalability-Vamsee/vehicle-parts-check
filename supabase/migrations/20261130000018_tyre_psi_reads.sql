-- Tyre PSI reader results (30 Nov 2026).
-- Table from Shivani's psi-reader repo, DEPLOY.md section 3 ("suggested table"), plus three columns for the test:
-- created_by, seconds, source.
-- Written only by the psi-read edge function (service role). RLS is on with no policies, and anon / authenticated
-- have no grants, so pages cannot read or write it directly.
create table public.tyre_psi_reads (
  id            bigserial primary key,
  check_id      bigint,          -- tyre check id in the ops app
  vehicle       text,
  tyre          text,            -- front / rear
  hub           text,
  photo_path    text,            -- Supabase Storage path of the photo (not stored in the test)
  status        text,            -- READ / RETAKE
  psi           numeric,
  reading       text,            -- exactly as on the screen
  unit          text,
  reason        text,
  attempt       int,             -- 1 = first photo, 2 = after one retake ...
  created_at    timestamptz default now(),
  created_by    uuid,            -- added: signed-in user who sent the photo
  seconds       numeric,         -- added: the reader's own time for the photo
  source        text             -- added: which page sent it, e.g. 'fleetpro-staging-test'
);

alter table public.tyre_psi_reads enable row level security;
revoke all on table public.tyre_psi_reads from anon, authenticated;
revoke all on sequence public.tyre_psi_reads_id_seq from anon, authenticated;

comment on table public.tyre_psi_reads is
  'Tyre PSI reader answers (Cloud Run psi-reader via edge function psi-read). Service role only. Created 30 Nov 2026.';

-- Page access: feature key 'psi-test' on a new group. Members are added by hand (emails are not kept in this public repo);
-- on 30 Nov: Shivani and Vamsee (superadmins see the page anyway).
insert into public.groups (name, description) values ('Tyre PSI test', 'Tyre PSI check (test) page on FleetPro staging (30 Nov 2026): Vamsee and Shivani');
insert into public.group_features (group_id, feature_key) select id, 'psi-test' from public.groups where name = 'Tyre PSI test';
