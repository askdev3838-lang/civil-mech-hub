-- =====================================================================
-- Update 009: save articles for later
-- Run this whole file once in Supabase: SQL Editor → New query → Run.
-- Safe to run more than once.
-- =====================================================================

-- user_id points at auth.users, not profiles, on purpose: a table that links articles and profiles
-- makes "author:profiles(...)" ambiguous in article queries (see 007).
create table if not exists public.saved_articles (
  user_id    uuid   not null references auth.users(id) on delete cascade,
  article_id bigint not null references public.articles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, article_id)
);
create index if not exists saved_articles_article_idx on public.saved_articles (article_id);

-- What a member saves is private: only they can see or change it
alter table public.saved_articles enable row level security;
drop policy if exists "saved read own" on public.saved_articles;
create policy "saved read own" on public.saved_articles for select to authenticated using (user_id = auth.uid());
drop policy if exists "saved add own" on public.saved_articles;
create policy "saved add own" on public.saved_articles for insert to authenticated with check (user_id = auth.uid());
drop policy if exists "saved remove own" on public.saved_articles;
create policy "saved remove own" on public.saved_articles for delete to authenticated using (user_id = auth.uid());
grant select, insert, delete on public.saved_articles to authenticated;
