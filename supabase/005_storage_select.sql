-- 005: let signed-in users delete their own uploaded files (and admins any file).
-- Supabase Storage only deletes files the user is also allowed to "see" (select), and there was
-- no select rule, so removing photos of deleted articles and old profile photos silently did nothing.
-- Reading files stays public through the public bucket URL; this rule only affects the storage API.

drop policy if exists "media read own or admin" on storage.objects;
create policy "media read own or admin" on storage.objects for select to authenticated
  using (bucket_id = 'media' and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin()));
