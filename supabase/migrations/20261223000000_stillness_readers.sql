-- Stillness job board readers, in the job seeker's own Supabase project.
--
-- The Stillness app (an artifact in the seeker's Claude account) keeps its
-- list of companies here through the seeker's Supabase connector. Every five
-- minutes pg_cron calls the stillness-readers Edge Function, which reads the
-- job boards that are due and saves their open roles. The app reads the
-- roles back through the same connector. Everything fits in the Free plan.
--
-- Nothing in the `stillness` schema is exposed to the Data API: the app
-- reaches it with the connector's SQL tool, and the function connects to the
-- database directly.

create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

create schema if not exists stillness;
revoke all on schema stillness from public, anon, authenticated;

create table if not exists stillness.boards (
  company_id  text primary key,
  name        text not null,
  ats_url     text,
  website     text,
  active      boolean not null default true,
  updated_at  timestamptz not null default now(),
  checked_at  timestamptz,
  status      text,            -- ok | empty | no_board | unsupported | error
  vendor      text,
  board_url   text,
  error       text,
  role_count  integer not null default 0,
  truncated   boolean not null default false
);

create table if not exists stillness.roles (
  company_id  text primary key references stillness.boards (company_id) on delete cascade,
  roles       jsonb not null default '[]'::jsonb,
  fetched_at  timestamptz not null default now()
);

create table if not exists stillness.runs (
  id          bigint generated always as identity primary key,
  started_at  timestamptz not null default now(),
  boards      integer not null default 0,
  ok          integer not null default 0,
  failed      integer not null default 0,
  note        text
);

alter table stillness.boards enable row level security;
alter table stillness.roles  enable row level security;
alter table stillness.runs   enable row level security;

-- The app sends its whole company list. New companies are added, changed
-- links reset the board so it's read again soon, and companies that left the
-- list (or were archived) stop being read.
create or replace function stillness.sync_boards(p jsonb)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  n integer := 0;
  b jsonb;
begin
  if jsonb_typeof(p) <> 'array' then
    raise exception 'sync_boards expects a JSON array';
  end if;
  for b in select * from jsonb_array_elements(p) loop
    continue when coalesce(b->>'id', '') = '' or coalesce(b->>'name', '') = '';
    insert into stillness.boards (company_id, name, ats_url, website, active, updated_at)
    values (
      left(b->>'id', 100), left(b->>'name', 200), nullif(left(b->>'atsUrl', 500), ''),
      nullif(left(b->>'website', 500), ''), coalesce((b->>'active')::boolean, true), now()
    )
    on conflict (company_id) do update set
      name = excluded.name,
      website = excluded.website,
      active = excluded.active,
      updated_at = now(),
      ats_url = excluded.ats_url,
      checked_at = case when stillness.boards.ats_url is distinct from excluded.ats_url
                        then null else stillness.boards.checked_at end;
    n := n + 1;
  end loop;
  update stillness.boards set active = false, updated_at = now()
   where active and company_id not in (select b2->>'id' from jsonb_array_elements(p) b2);
  return n;
end;
$$;

-- One row per company: what the last read found.
create or replace function stillness.roles_summary()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', b.company_id, 'status', b.status, 'vendor', b.vendor, 'boardUrl', b.board_url,
    'roleCount', b.role_count, 'checkedAt', b.checked_at, 'error', b.error, 'truncated', b.truncated
  )), '[]'::jsonb)
  from stillness.boards b where b.active;
$$;

-- One company's open roles, newest first, with descriptions shortened so the
-- answer stays small enough for the connector to hand to the app. With
-- keywords ("product manager, pm"), only titles that hold every word of one
-- of them, as whole words, come back: the same rule the app uses, so "pm"
-- doesn't match "Development".
drop function if exists stillness.roles_for(text);
create or replace function stillness.roles_for(p_company text, p_keywords text default null)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with kw as (
    select coalesce(array_agg(trim(k)) filter (where trim(k) <> ''), '{}'::text[]) as ks
      from regexp_split_to_table(lower(coalesce(p_keywords, '')), '[,;\n]+') k
  )
  select coalesce((
    select jsonb_agg(s.e || jsonb_build_object('description', left(coalesce(s.e->>'description', ''), 300)))
      from (
        select e
          from stillness.roles r, jsonb_array_elements(r.roles) e, kw
         where r.company_id = p_company
           and (cardinality(kw.ks) = 0 or exists (
                 select 1 from unnest(kw.ks) k
                  where not exists (
                    select 1 from regexp_split_to_table(k, '\s+') w
                     where w <> ''
                       and lower(coalesce(e->>'title', '')) !~
                           ('(^|[^a-z0-9])' || regexp_replace(w, '([^a-z0-9])', '\\\1', 'g') || '([^a-z0-9]|$)'))))
         limit 200
      ) s
  ), '[]'::jsonb);
$$;

-- When the readers last ran, for the app's status line.
create or replace function stillness.status()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'lastRunAt', (select max(started_at) from stillness.runs),
    'boards', (select count(*) from stillness.boards where active),
    'withRoles', (select count(*) from stillness.boards where active and status = 'ok'),
    'failing', (select count(*) from stillness.boards where active and status = 'error'),
    'scheduled', exists (select 1 from cron.job where jobname = 'stillness-readers')
  );
$$;

-- Ask the Edge Function to run now. With a company id, that company is read
-- first. The function's URL and key are kept in Vault (see SETUP.md).
create or replace function stillness.run_now(p_company text default null)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  url text;
  key text;
  req bigint;
begin
  if p_company is not null then
    update stillness.boards set checked_at = null where company_id = p_company;
  end if;
  select decrypted_secret into url from vault.decrypted_secrets where name = 'stillness_project_url';
  select decrypted_secret into key from vault.decrypted_secrets where name = 'stillness_function_key';
  if url is null or key is null then
    raise exception 'Stillness readers are not set up: missing Vault secrets stillness_project_url / stillness_function_key';
  end if;
  select net.http_post(
    url := url || '/functions/v1/stillness-readers',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || key),
    body := jsonb_build_object('company', p_company),
    timeout_milliseconds := 150000
  ) into req;
  return req;
end;
$$;

revoke all on all functions in schema stillness from public, anon, authenticated;

-- Every five minutes. Each run reads the boards that are most overdue, a few
-- at a time, so a board is read about hourly for a list of up to ~90 companies.
select cron.unschedule('stillness-readers') where exists (select 1 from cron.job where jobname = 'stillness-readers');
select cron.schedule('stillness-readers', '*/5 * * * *', $$ select stillness.run_now(); $$);
