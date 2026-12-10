-- Optional: a second login that can only write scores, for tools that run on
-- your own PC (the daken watcher in db/iidx/daken/ and the daken plugin) so
-- they don't need your owner password. Run in the Supabase SQL Editor. Safe to
-- re-run. Never commit the real UUID.
--
-- 1. Authentication > Users > Add user: an email and password for the
--    uploader (tick Auto Confirm User). Use these in the tool's .env or
--    rg_score_tracker.json instead of your owner login.
-- 2. Copy that user's UUID and replace every <UPLOADER_UUID> below.
-- 3. Run this file.
--
-- What it can do: insert and update rows of `scores` (an upsert needs both).
-- The ratchet and attempt-log triggers are security definer, so they still
-- run as before. What it can't do: delete scores or attempts, or touch
-- songs, charts or external IDs, since no policy lets it. Everything stays
-- publicly readable as before.
--
-- To revoke: delete the user in Authentication > Users, or drop both
-- policies below.

drop policy if exists "uploader write scores" on scores;
create policy "uploader write scores" on scores
  for insert with check (auth.uid() = '<UPLOADER_UUID>'::uuid);

drop policy if exists "uploader update scores" on scores;
create policy "uploader update scores" on scores
  for update using (auth.uid() = '<UPLOADER_UUID>'::uuid);

-- Check: should list the owner policies plus these two.
-- select policyname, cmd from pg_policies where tablename = 'scores' order by policyname;
