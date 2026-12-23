-- =====================================================================
-- Update 011: weekly e-mail (top 5 articles), only for members who turn it on
-- Run this whole file once in Supabase: SQL Editor → New query → Run.
-- Safe to run more than once.
-- =====================================================================

-- One row per member who has ever switched it on. No row = no e-mail.
create table if not exists public.email_prefs (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  weekly       boolean not null default false,
  token        uuid not null default gen_random_uuid() unique,   -- the secret in the unsubscribe link
  changed_at   timestamptz not null default now(),
  last_sent_at timestamptz
);

-- Members can see only their own on/off setting (never the token), and change it only through the function below.
alter table public.email_prefs enable row level security;
revoke all on public.email_prefs from anon, authenticated;
grant select (user_id, weekly) on public.email_prefs to authenticated;
drop policy if exists "email prefs read own" on public.email_prefs;
create policy "email prefs read own" on public.email_prefs for select to authenticated using (user_id = auth.uid());

create or replace function public.set_weekly_email(turn_on boolean)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Please sign in first.'; end if;
  insert into email_prefs (user_id, weekly) values (auth.uid(), coalesce(turn_on, false))
    on conflict (user_id) do update set weekly = excluded.weekly, changed_at = now();
  return coalesce(turn_on, false);
end $$;
revoke all on function public.set_weekly_email(boolean) from public, anon;
grant execute on function public.set_weekly_email(boolean) to authenticated;

-- The link in the e-mail: works without signing in, and can only switch the e-mail off.
create or replace function public.unsubscribe_weekly(link_token uuid)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update email_prefs set weekly = false, changed_at = now() where token = link_token;
  return found;
end $$;
revoke all on function public.unsubscribe_weekly(uuid) from public;
grant execute on function public.unsubscribe_weekly(uuid) to anon, authenticated;

-- Who still has to get this week's e-mail. Contains addresses, so only the bot's secret key may call it.
create or replace function public.weekly_email_recipients(since timestamptz, only_admins boolean default false, max_rows int default 60)
returns table (user_id uuid, email text, full_name text, stream text, token uuid)
language sql stable security definer set search_path = public as $$
  select e.user_id, u.email::text, p.full_name, p.stream, e.token
  from email_prefs e
  join auth.users u on u.id = e.user_id
  join profiles p on p.id = e.user_id
  where e.weekly and u.email is not null and u.email_confirmed_at is not null
    and case when only_admins then p.role = 'admin' 
             else e.changed_at < since and (e.last_sent_at is null or e.last_sent_at < since) end   -- switched on midweek: starts next Monday
  order by e.last_sent_at nulls first, e.changed_at
  limit max_rows;
$$;
revoke all on function public.weekly_email_recipients(timestamptz, boolean, int) from public, anon, authenticated;
grant execute on function public.weekly_email_recipients(timestamptz, boolean, int) to service_role;
grant select, update on public.email_prefs to service_role;

notify pgrst, 'reload schema';
