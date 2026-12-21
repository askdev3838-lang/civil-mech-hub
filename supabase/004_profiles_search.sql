-- =====================================================================
-- Update 004: richer user profiles, admin user details, better search
-- Run this whole file once in Supabase: SQL Editor → New query → Run.
-- Safe to run more than once.
-- =====================================================================

-- ---------- Profile details (all of these are PUBLIC: shown on the member's profile page) ----------
alter table public.profiles add column if not exists headline         text;
alter table public.profiles add column if not exists bio              text;
alter table public.profiles add column if not exists organization     text;
alter table public.profiles add column if not exists city             text;
alter table public.profiles add column if not exists experience_years int;
alter table public.profiles add column if not exists skills           text[] not null default '{}';
alter table public.profiles add column if not exists linkedin_url     text;
alter table public.profiles add column if not exists website_url      text;
alter table public.profiles add column if not exists avatar_url       text;
alter table public.profiles add column if not exists updated_at       timestamptz;

alter table public.profiles drop constraint if exists profiles_details_check;
alter table public.profiles add constraint profiles_details_check check (
      (headline is null or char_length(headline) <= 120)
  and (bio is null or char_length(bio) <= 1500)
  and (organization is null or char_length(organization) <= 120)
  and (city is null or char_length(city) <= 80)
  and (experience_years is null or experience_years between 0 and 60)
  and cardinality(skills) <= 15
  and (linkedin_url is null or linkedin_url ~* '^https://([a-z]{2,3}\.)?(www\.)?linkedin\.com/[^\s<>"]{1,200}$')
  and (website_url is null or website_url ~* '^https://[^\s<>"]{3,300}$')
  -- profile photos can only come from this project's own storage bucket
  and (avatar_url is null or avatar_url ~* '^https://[a-z0-9]+\.supabase\.co/storage/v1/object/public/media/[^\s<>"]+$')
);

-- Each skill: 1–40 characters
create or replace function public.skills_ok(s text[]) returns boolean
language sql immutable as $$ select coalesce(bool_and(char_length(btrim(x)) between 1 and 40), true) from unnest(s) x $$;
alter table public.profiles drop constraint if exists profiles_skills_check;
alter table public.profiles add constraint profiles_skills_check check (public.skills_ok(skills));

-- Keep updated_at current (the existing guard trigger still protects role and the verified badge)
create or replace function public.profiles_touch()
returns trigger language plpgsql as $$ begin new.updated_at := now(); return new; end $$;
drop trigger if exists profiles_touch on public.profiles;
create trigger profiles_touch before update on public.profiles
  for each row execute function public.profiles_touch();

-- ---------- Admin: list users with e-mail, activity and article counts ----------
drop function if exists public.admin_list_users();
create function public.admin_list_users()
returns table (
  id uuid, email text, email_confirmed boolean, last_sign_in_at timestamptz,
  full_name text, country text, college text, stream text, specialization text, year_of_passing int,
  role text, college_verified boolean, created_at timestamptz,
  headline text, organization text, city text, avatar_url text, linkedin_url text,
  published bigint, pending bigint, rejected bigint, comments bigint
)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Only the admin can list users';
  end if;
  return query
    select p.id, u.email::text, (u.email_confirmed_at is not null), u.last_sign_in_at,
           p.full_name, p.country, p.college, p.stream, p.specialization, p.year_of_passing,
           p.role, p.college_verified, p.created_at,
           p.headline, p.organization, p.city, p.avatar_url, p.linkedin_url,
           (select count(*) from public.articles a where a.author_id = p.id and a.status = 'approved'),
           (select count(*) from public.articles a where a.author_id = p.id and a.status = 'pending'),
           (select count(*) from public.articles a where a.author_id = p.id and a.status = 'rejected'),
           (select count(*) from public.comments c where c.author_id = p.id)
    from public.profiles p join auth.users u on u.id = p.id
    order by p.created_at desc;
end $$;

-- ---------- Search: full-text index over title, summary, topic and text ----------
-- Finds "steel beams" when the article says "steel beam", ranks title matches first.
alter table public.articles add column if not exists fts tsvector generated always as (
     setweight(to_tsvector('english', coalesce(title, '')), 'A')
  || setweight(to_tsvector('english', coalesce(summary, '') || ' ' || coalesce(specialization, '')), 'B')
  || setweight(to_tsvector('english', left(coalesce(body, ''), 60000)), 'C')
) stored;
create index if not exists articles_fts_idx on public.articles using gin (fts);
