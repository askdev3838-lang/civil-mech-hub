-- =====================================================================
-- CoreEngineers — database setup
-- Run this whole file once in Supabase: Dashboard → SQL Editor → New query
-- Then run 002_specializations_comments.sql the same way.
-- =====================================================================

-- ---------- Profiles (one row per registered user) ----------
create table if not exists public.profiles (
  id               uuid primary key references auth.users(id) on delete cascade,
  full_name        text not null check (char_length(full_name) between 2 and 80),
  country          text not null check (char_length(country) between 2 and 80),
  college          text not null check (char_length(college) between 3 and 200),
  stream           text not null check (stream in ('Civil Engineering', 'Mechanical Engineering', 'Other Engineering')),
  year_of_passing  int  not null check (year_of_passing between 1950 and 2100),
  role             text not null default 'user' check (role in ('user', 'admin')),
  college_verified boolean not null default false,
  created_at       timestamptz not null default now()
);

-- Is the current logged-in user an admin?
create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin');
$$;

-- Create the profile automatically from the sign-up form data
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, full_name, country, college, stream, year_of_passing)
  values (
    new.id,
    trim(new.raw_user_meta_data ->> 'full_name'),
    trim(new.raw_user_meta_data ->> 'country'),
    trim(new.raw_user_meta_data ->> 'college'),
    new.raw_user_meta_data ->> 'stream',
    (new.raw_user_meta_data ->> 'year_of_passing')::int
  );
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users for each row execute function public.handle_new_user();

-- Users may edit their own profile, but never their role or verified badge
create or replace function public.profiles_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or public.is_admin() then   -- SQL editor / service key / admin
    return new;
  end if;
  new.role := old.role;
  if new.college is distinct from old.college or new.country is distinct from old.country then
    new.college_verified := false;                  -- changed college → needs re-verification
  else
    new.college_verified := old.college_verified;
  end if;
  return new;
end $$;

drop trigger if exists profiles_guard on public.profiles;
create trigger profiles_guard before update on public.profiles
  for each row execute function public.profiles_guard();

alter table public.profiles enable row level security;
drop policy if exists "profiles readable" on public.profiles;
create policy "profiles readable" on public.profiles for select to anon, authenticated using (true);
drop policy if exists "profiles self update" on public.profiles;
create policy "profiles self update" on public.profiles for update to authenticated
  using (id = auth.uid() or public.is_admin());

-- ---------- Articles ----------
create table if not exists public.articles (
  id           bigint generated always as identity primary key,
  author_id    uuid references public.profiles(id) on delete set null,
  is_bot       boolean not null default false,
  title        text not null check (char_length(title) between 5 and 200),
  category     text not null check (category in ('civil', 'mechanical')),
  summary      text check (char_length(summary) <= 500),
  body         text not null default '',
  media        jsonb not null default '[]'::jsonb,   -- [{type, url, name, path?}]
  source_url   text unique,                          -- used by the news bot to avoid duplicates
  status       text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  review_note  text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  published_at timestamptz
);
create index if not exists articles_feed_idx on public.articles (status, published_at desc);
create index if not exists articles_author_idx on public.articles (author_id);

-- Normal users can never publish directly: every insert/edit goes back to "pending"
create or replace function public.articles_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  new.updated_at := now();

  if auth.uid() is null or public.is_admin() then   -- bot (service key) or admin
    if new.status = 'approved' and (tg_op = 'INSERT' or old.status <> 'approved') then
      new.published_at := now();
    end if;
    return new;
  end if;

  new.status := 'pending';
  new.is_bot := false;
  new.published_at := null;
  if tg_op = 'UPDATE' then
    new.author_id   := old.author_id;
    new.source_url  := old.source_url;
    new.review_note := old.review_note;
  else
    new.source_url  := null;
    new.review_note := null;
  end if;
  return new;
end $$;

drop trigger if exists articles_guard on public.articles;
create trigger articles_guard before insert or update on public.articles
  for each row execute function public.articles_guard();

alter table public.articles enable row level security;
drop policy if exists "articles read" on public.articles;
create policy "articles read" on public.articles for select to anon, authenticated
  using (status = 'approved' or author_id = auth.uid() or public.is_admin());
drop policy if exists "articles insert own" on public.articles;
create policy "articles insert own" on public.articles for insert to authenticated
  with check (author_id = auth.uid());
drop policy if exists "articles update own or admin" on public.articles;
create policy "articles update own or admin" on public.articles for update to authenticated
  using (author_id = auth.uid() or public.is_admin());
drop policy if exists "articles delete own or admin" on public.articles;
create policy "articles delete own or admin" on public.articles for delete to authenticated
  using (author_id = auth.uid() or public.is_admin());

-- ---------- Admin: list users with their e-mail ----------
create or replace function public.admin_list_users()
returns table (
  id uuid, email text, email_confirmed boolean, full_name text, country text, college text,
  stream text, year_of_passing int, role text, college_verified boolean, created_at timestamptz
)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Only the admin can list users';
  end if;
  return query
    select p.id, u.email::text, (u.email_confirmed_at is not null), p.full_name, p.country, p.college,
           p.stream, p.year_of_passing, p.role, p.college_verified, p.created_at
    from public.profiles p join auth.users u on u.id = p.id
    order by p.created_at desc;
end $$;

-- ---------- File storage (images, PDFs, audio, short videos) ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('media', 'media', true, 10485760)            -- 10 MB per file (see 003_storage_limits.sql)
on conflict (id) do nothing;

drop policy if exists "media upload own folder" on storage.objects;
create policy "media upload own folder" on storage.objects for insert to authenticated
  with check (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "media delete own or admin" on storage.objects;
create policy "media delete own or admin" on storage.objects for delete to authenticated
  using (bucket_id = 'media' and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin()));

-- =====================================================================
-- AFTER you register on the website with your own e-mail, run this once
-- (replace the e-mail) to make yourself the admin:
--
--   update public.profiles set role = 'admin', college_verified = true
--   where id = (select id from auth.users where email = 'you@example.com');
-- =====================================================================
