-- =====================================================================
-- Update 008: "Featured" articles (editor's picks at the top of the home page)
-- Run this whole file once in Supabase: SQL Editor → New query → Run.
-- Safe to run more than once.
-- =====================================================================

alter table public.articles add column if not exists featured boolean not null default false;
create index if not exists articles_featured_idx on public.articles (published_at desc) where featured and status = 'approved';

-- Only editors (admins) can feature an article; members' inserts and edits keep the old value.
create or replace function public.articles_featured_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and not public.is_admin() then
    new.featured := case when tg_op = 'UPDATE' then old.featured else false end;
  end if;
  if new.status <> 'approved' then new.featured := false; end if;  -- unpublished articles can't stay featured
  return new;
end $$;

drop trigger if exists articles_featured_guard on public.articles;
create trigger articles_featured_guard before insert or update on public.articles
  for each row execute function public.articles_featured_guard();
