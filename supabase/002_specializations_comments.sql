-- =====================================================================
-- Update 002: civil & mechanical only, specializations, comments
-- Run this whole file once in Supabase: SQL Editor → New query → Run.
-- Safe to run more than once.
-- =====================================================================

-- ---------- Streams: civil and mechanical only ----------
update public.profiles set stream = 'Civil Engineering'
where stream not in ('Civil Engineering', 'Mechanical Engineering');

alter table public.profiles drop constraint if exists profiles_stream_check;
alter table public.profiles add constraint profiles_stream_check
  check (stream in ('Civil Engineering', 'Mechanical Engineering'));

-- ---------- Specializations (e.g. Structural, Geotechnical, Thermal) ----------
alter table public.profiles add column if not exists specialization text;
alter table public.profiles drop constraint if exists profiles_specialization_check;
alter table public.profiles add constraint profiles_specialization_check
  check (specialization is null or char_length(specialization) between 2 and 80);

alter table public.articles add column if not exists specialization text;
alter table public.articles drop constraint if exists articles_specialization_check;
alter table public.articles add constraint articles_specialization_check
  check (specialization is null or char_length(specialization) between 2 and 80);
create index if not exists articles_spec_idx on public.articles (category, specialization, published_at desc);

-- Sign-up form now also sends the specialization
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, full_name, country, college, stream, specialization, year_of_passing)
  values (
    new.id,
    trim(new.raw_user_meta_data ->> 'full_name'),
    trim(new.raw_user_meta_data ->> 'country'),
    trim(new.raw_user_meta_data ->> 'college'),
    new.raw_user_meta_data ->> 'stream',
    nullif(trim(new.raw_user_meta_data ->> 'specialization'), ''),
    (new.raw_user_meta_data ->> 'year_of_passing')::int
  );
  return new;
end $$;

-- ---------- Comments ----------
create table if not exists public.comments (
  id         bigint generated always as identity primary key,
  article_id bigint not null references public.articles(id) on delete cascade,
  author_id  uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  body       text not null check (char_length(btrim(body)) between 2 and 2000),
  created_at timestamptz not null default now()
);
create index if not exists comments_article_idx on public.comments (article_id, created_at);
create index if not exists comments_recent_idx on public.comments (created_at desc);

alter table public.comments enable row level security;

-- Anyone can read comments on published articles; the admin can read all
drop policy if exists "comments read" on public.comments;
create policy "comments read" on public.comments for select to anon, authenticated
  using (public.is_admin() or exists (
    select 1 from public.articles a where a.id = article_id and a.status = 'approved'));

-- Signed-in users can comment, as themselves, on published articles only
drop policy if exists "comments insert" on public.comments;
create policy "comments insert" on public.comments for insert to authenticated
  with check (author_id = auth.uid() and exists (
    select 1 from public.articles a where a.id = article_id and a.status = 'approved'));

-- Users delete their own comments; the admin can delete any
drop policy if exists "comments delete" on public.comments;
create policy "comments delete" on public.comments for delete to authenticated
  using (author_id = auth.uid() or public.is_admin());
