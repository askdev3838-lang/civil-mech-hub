-- =====================================================================
-- Update 010: notifications (the bell in the menu)
-- Run this whole file once in Supabase: SQL Editor → New query → Run.
-- Safe to run more than once.
-- =====================================================================

-- People are linked through auth.users, not profiles, so article queries stay unambiguous (see 007 and 009).
create table if not exists public.notifications (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references auth.users(id) on delete cascade,      -- who is told
  kind       text not null check (kind in ('approved', 'rejected', 'comment', 'thread', 'follower', 'new_article')),
  actor_id   uuid references auth.users(id) on delete cascade,               -- who did it (not set for editors' decisions)
  article_id bigint references public.articles(id) on delete cascade,
  comment_id bigint references public.comments(id) on delete cascade,
  created_at timestamptz not null default now(),
  read_at    timestamptz
);
create index if not exists notifications_user_idx on public.notifications (user_id, created_at desc);
create index if not exists notifications_article_idx on public.notifications (article_id);
create index if not exists notifications_comment_idx on public.notifications (comment_id);
create index if not exists notifications_actor_idx on public.notifications (actor_id);
-- Told once per follower and once per new article, even after unfollow/follow or an edit
create unique index if not exists notifications_once_follower on public.notifications (user_id, actor_id) where kind = 'follower';
create unique index if not exists notifications_once_article on public.notifications (user_id, article_id) where kind = 'new_article';

-- Members see only their own, and can only mark them as read. Only the triggers below add rows.
alter table public.notifications enable row level security;
revoke all on public.notifications from anon, authenticated;
grant select, update (read_at) on public.notifications to authenticated;
drop policy if exists "notifications read own" on public.notifications;
create policy "notifications read own" on public.notifications for select to authenticated using (user_id = auth.uid());
drop policy if exists "notifications mark own" on public.notifications;
create policy "notifications mark own" on public.notifications for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- In every trigger: a problem with a notification must never stop the comment, follow or approval itself.

-- ---------- Article approved / not published; new article from someone you follow ----------
create or replace function public.notify_article()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.author_id is null or new.is_bot then return null; end if;
  if tg_op = 'UPDATE' and new.status is not distinct from old.status then return null; end if;

  if tg_op = 'UPDATE' and new.status in ('approved', 'rejected') and auth.uid() is distinct from new.author_id then
    insert into notifications (user_id, kind, article_id) values (new.author_id, new.status, new.id);
  end if;
  if new.status = 'approved' then
    insert into notifications (user_id, kind, actor_id, article_id)
      select f.follower_id, 'new_article', new.author_id, new.id from follows f where f.followee_id = new.author_id
    on conflict do nothing;
  end if;
  delete from notifications where user_id = new.author_id and created_at < now() - interval '180 days';
  return null;
exception when others then
  raise warning 'notify_article: %', sqlerrm;
  return null;
end $$;
drop trigger if exists notify_article on public.articles;
create trigger notify_article after insert or update of status on public.articles
  for each row execute function public.notify_article();

-- ---------- Comment on your article, or on an article you also commented on ----------
create or replace function public.notify_comment()
returns trigger language plpgsql security definer set search_path = public as $$
declare owner uuid;
begin
  select author_id into owner from articles where id = new.article_id;
  if owner is not null and owner <> new.author_id then
    insert into notifications (user_id, kind, actor_id, article_id, comment_id)
      values (owner, 'comment', new.author_id, new.article_id, new.id);
  end if;
  -- Others in the discussion: at most one unread notice per article, so a busy discussion doesn't flood them
  insert into notifications (user_id, kind, actor_id, article_id, comment_id)
    select distinct c.author_id, 'thread', new.author_id, new.article_id, new.id
    from comments c
    where c.article_id = new.article_id and c.author_id <> new.author_id and c.author_id is distinct from owner
      and not exists (select 1 from notifications n where n.user_id = c.author_id and n.kind = 'thread'
                      and n.article_id = new.article_id and n.read_at is null);
  return null;
exception when others then
  raise warning 'notify_comment: %', sqlerrm;
  return null;
end $$;
drop trigger if exists notify_comment on public.comments;
create trigger notify_comment after insert on public.comments
  for each row execute function public.notify_comment();

-- ---------- New follower ----------
create or replace function public.notify_follow()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into notifications (user_id, kind, actor_id) values (new.followee_id, 'follower', new.follower_id)
  on conflict do nothing;
  return null;
exception when others then
  raise warning 'notify_follow: %', sqlerrm;
  return null;
end $$;
drop trigger if exists notify_follow on public.follows;
create trigger notify_follow after insert on public.follows
  for each row execute function public.notify_follow();
