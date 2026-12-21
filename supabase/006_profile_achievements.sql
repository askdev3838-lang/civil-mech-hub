-- =====================================================================
-- Update 006: achievements and more profile links
-- Run this whole file once in Supabase: SQL Editor → New query → Run.
-- Safe to run more than once. Both lists are PUBLIC (shown on the profile page).
-- =====================================================================

alter table public.profiles add column if not exists achievements jsonb not null default '[]'::jsonb;
alter table public.profiles add column if not exists links        jsonb not null default '[]'::jsonb;

-- Achievements: up to 20 of {kind, title, org?, year?, url?}
create or replace function public.achievements_ok(a jsonb) returns boolean
language sql immutable as $$
  select jsonb_typeof(a) = 'array' and jsonb_array_length(a) <= 20 and coalesce((
    select bool_and(
          jsonb_typeof(x) = 'object'
      and not exists (select 1 from jsonb_object_keys(x) k where k not in ('kind', 'title', 'org', 'year', 'url'))
      and (x->>'kind') in ('award', 'certification', 'publication', 'project', 'patent', 'other')
      and char_length(coalesce(x->>'title', '')) between 2 and 150
      and char_length(coalesce(x->>'org', '')) <= 120
      and (x->>'year' is null or (x->>'year') ~ '^(19[5-9][0-9]|20[0-9][0-9])$')
      and (x->>'url' is null or (x->>'url') ~* '^https://[^\s<>"]{3,300}$'))
    from jsonb_array_elements(case when jsonb_typeof(a) = 'array' then a else '[]'::jsonb end) x), true)
$$;

-- Extra links: up to 8 of {kind, url, label?}
create or replace function public.profile_links_ok(a jsonb) returns boolean
language sql immutable as $$
  select jsonb_typeof(a) = 'array' and jsonb_array_length(a) <= 8 and coalesce((
    select bool_and(
          jsonb_typeof(x) = 'object'
      and not exists (select 1 from jsonb_object_keys(x) k where k not in ('kind', 'url', 'label'))
      and (x->>'kind') in ('github', 'scholar', 'researchgate', 'orcid', 'x', 'youtube', 'instagram', 'portfolio', 'other')
      and (x->>'url') ~* '^https://[^\s<>"]{3,300}$'
      and char_length(coalesce(x->>'label', '')) <= 40)
    from jsonb_array_elements(case when jsonb_typeof(a) = 'array' then a else '[]'::jsonb end) x), true)
$$;

alter table public.profiles drop constraint if exists profiles_achievements_check;
alter table public.profiles add constraint profiles_achievements_check check (public.achievements_ok(achievements));
alter table public.profiles drop constraint if exists profiles_links_check;
alter table public.profiles add constraint profiles_links_check check (public.profile_links_ok(links));

-- Also in 005 (run it too if you haven't): lets members delete their own uploaded files
drop policy if exists "media read own or admin" on storage.objects;
create policy "media read own or admin" on storage.objects for select to authenticated
  using (bucket_id = 'media' and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin()));
