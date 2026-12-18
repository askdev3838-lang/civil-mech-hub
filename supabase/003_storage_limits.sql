-- =====================================================================
-- Update 003: smaller uploads, so the free 1 GB of storage lasts.
-- Run once in Supabase: SQL Editor → New query → paste → Run. Safe to run again.
-- The website already refuses bigger files; this makes the server refuse them too,
-- so nobody can get around the limit by calling the API directly.
-- =====================================================================
update storage.buckets
set file_size_limit = 10485760          -- 10 MB per file (keep in step with MAX_FILE_MB in app.js)
where id = 'media';

-- Check: should show 10485760
select id, file_size_limit from storage.buckets where id = 'media';
