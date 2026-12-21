-- Equalizer schema v21: security hardening
-- Run this once in the Supabase SQL Editor (Project → SQL Editor → New query → Run).
-- Deploy the matching index.html FIRST: the older one writes profiles.role at
-- signup, which this migration no longer allows. Safe before or after v20.

begin;

-- 1. Profiles: RLS limits students to their own ROW, but not to particular
-- COLUMNS, so they could have set is_pro / stripe_* / role on themselves.
-- Only the columns listed here are writable from the browser. Any column added
-- later is locked by default until it is granted explicitly.
revoke insert, update, delete, truncate on public.profiles from public, anon, authenticated;
grant insert (id, name, grade, target_test, target_date, policy_accepted) on public.profiles to authenticated;
grant update (name, grade, target_test, target_date, policy_accepted) on public.profiles to authenticated;

-- Second layer behind the HTML escaping in index.html. "not valid" means
-- existing rows aren't checked now, only new and changed ones.
alter table public.profiles drop constraint if exists profiles_name_safe;
alter table public.profiles add constraint profiles_name_safe
  check (char_length(name) between 1 and 80 and name !~ '[<>]') not valid;

-- 2. Leaderboard: signed-in users only, first names only, no user ids.
-- The view still runs as its owner on purpose (see schema.sql).
drop view if exists public.leaderboard_view;
create view public.leaderboard_view as
  select split_part(btrim(p.name), ' ', 1) as name,
         pr.points,
         (pr.user_id = auth.uid()) as is_you
  from public.progress pr
  join public.profiles p on p.id = pr.user_id;

-- Supabase grants new views to anon by default, so take that away explicitly.
revoke all on public.leaderboard_view from public, anon, authenticated;
grant select on public.leaderboard_view to authenticated;

-- 3. Points: the browser reports its own score, so cap what one account can
-- gain per UTC day. This bounds cheating rather than preventing it; preventing
-- it would mean checking every answer on the server.
alter table public.progress add column if not exists points_day date;
alter table public.progress add column if not exists points_gained_today int not null default 0;

create or replace function public.limit_points_gain()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  daily_cap constant int := 3000; -- 300 correct answers
  today constant date := (now() at time zone 'utc')::date;
  used int := 0;
  gain int;
begin
  -- Only browser requests are limited, not the SQL editor or the service role.
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.points := 0;
    new.points_day := today;
    new.points_gained_today := 0;
    return new;
  end if;

  if old.points_day = today then
    used := old.points_gained_today;
  end if;
  gain := least(greatest(coalesce(new.points, 0), 0)::bigint - old.points, daily_cap - used)::int;
  new.points := old.points + gain;
  -- Taken from the old row, so the client can't reset its own allowance.
  new.points_day := today;
  new.points_gained_today := used + greatest(gain, 0);
  return new;
end;
$$;

drop trigger if exists progress_limit_points_gain on public.progress;
create trigger progress_limit_points_gain
  before insert or update on public.progress
  for each row execute function public.limit_points_gain();

commit;
