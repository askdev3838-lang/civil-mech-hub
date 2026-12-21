-- =====================================================================
-- Update 007: follow authors, like / dislike articles
-- Run this whole file once in Supabase: SQL Editor → New query → Run.
-- Safe to run more than once.
-- =====================================================================

-- ---------- Follows: who follows whom (public, like on most sites) ----------
create table if not exists public.follows (
  follower_id uuid not null references public.profiles(id) on delete cascade,
  followee_id uuid not null references public.profiles(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (follower_id, followee_id),
  constraint follows_not_self check (follower_id <> followee_id)
);
create index if not exists follows_followee_idx on public.follows (followee_id);

alter table public.follows enable row level security;
drop policy if exists "follows read" on public.follows;
create policy "follows read" on public.follows for select to anon, authenticated using (true);
drop policy if exists "follows add own" on public.follows;
create policy "follows add own" on public.follows for insert to authenticated with check (follower_id = auth.uid());
drop policy if exists "follows remove own" on public.follows;
create policy "follows remove own" on public.follows for delete to authenticated using (follower_id = auth.uid());

-- ---------- Reactions: one like (1) or dislike (-1) per member per article ----------
create table if not exists public.article_reactions (
  article_id bigint not null references public.articles(id) on delete cascade,
  user_id    uuid   not null references public.profiles(id) on delete cascade,
  value      smallint not null check (value in (1, -1)),
  created_at timestamptz not null default now(),
  primary key (article_id, user_id)
);
create index if not exists article_reactions_user_idx on public.article_reactions (user_id);

-- Who reacted how stays private: members see only their own reaction
alter table public.article_reactions enable row level security;
drop policy if exists "reactions read own" on public.article_reactions;
create policy "reactions read own" on public.article_reactions for select to authenticated
  using (user_id = auth.uid() or public.is_admin());
drop policy if exists "reactions add own" on public.article_reactions;
create policy "reactions add own" on public.article_reactions for insert to authenticated
  with check (user_id = auth.uid()
    and exists (select 1 from public.articles a where a.id = article_id and a.status = 'approved'
                and a.author_id is distinct from auth.uid()));   -- no reacting to your own article
drop policy if exists "reactions change own" on public.article_reactions;
create policy "reactions change own" on public.article_reactions for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid() and value in (1, -1));
drop policy if exists "reactions remove own" on public.article_reactions;
create policy "reactions remove own" on public.article_reactions for delete to authenticated
  using (user_id = auth.uid());

-- ---------- Totals per article, kept up to date by a trigger ----------
-- (A separate table, so counting never touches the articles row or its review status.)
create table if not exists public.article_stats (
  article_id bigint primary key references public.articles(id) on delete cascade,
  likes      int not null default 0,
  dislikes   int not null default 0
);
alter table public.article_stats enable row level security;
drop policy if exists "stats read" on public.article_stats;
create policy "stats read" on public.article_stats for select to anon, authenticated using (true);
-- no insert/update/delete policies: only the trigger below writes here

create or replace function public.article_reactions_count()
returns trigger language plpgsql security definer set search_path = public as $$
declare aid bigint := coalesce(new.article_id, old.article_id);
begin
  -- the article itself is being deleted: nothing to count
  if not exists (select 1 from public.articles where id = aid) then return null; end if;
  insert into public.article_stats (article_id, likes, dislikes)
    select aid,
           count(*) filter (where value = 1),
           count(*) filter (where value = -1)
    from public.article_reactions where article_id = aid
  on conflict (article_id) do update set likes = excluded.likes, dislikes = excluded.dislikes;
  return null;
end $$;

drop trigger if exists article_reactions_count on public.article_reactions;
create trigger article_reactions_count after insert or update or delete on public.article_reactions
  for each row execute function public.article_reactions_count();
