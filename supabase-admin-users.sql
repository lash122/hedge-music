-- ============================================================
-- Admin: per-user management + moderation + trash/restore
-- ADDITIVE, idempotent. Run AFTER supabase-setup.sql in SQL Editor.
-- Everything is admin-gated (public.is_admin()), least-privilege grants.
-- Admin UI (admin.html) degrades gracefully until this is applied.
-- ============================================================

-- ------------------------------------------------------------
-- 0. REJECTED SIGN-UPS (a "no" is remembered; the account itself is kept)
-- No policies on purpose: only the admin functions below read or change it.
-- ------------------------------------------------------------
create table if not exists public.rejected_users (
  user_id uuid primary key references auth.users(id) on delete cascade,
  rejected_by uuid references auth.users(id) on delete set null,
  rejected_at timestamptz not null default now()
);
alter table public.rejected_users enable row level security;

-- ------------------------------------------------------------
-- 1. USER ROSTER + STATS (single round trip for the Users + Pending cards)
-- (dropped first: columns were added, and Postgres can't replace a function with new columns)
-- ------------------------------------------------------------
drop function if exists public.get_all_users();
create or replace function public.get_all_users()
returns table (
  id uuid, email text, created_at timestamptz,
  approved boolean, is_admin boolean, rejected boolean, confirmed boolean,
  tracks bigint, q_pending bigint, q_errors bigint, queued bigint,
  playlists bigint, plays bigint, events bigint, bytes bigint
)
language sql stable security definer set search_path = public as $$
  select u.id, u.email, u.created_at,
         (a.user_id is not null) as approved,
         (ad.user_id is not null) as is_admin,
         (r.user_id is not null) as rejected,
         (u.email_confirmed_at is not null) as confirmed,
         coalesce(t.tracks, 0) as tracks,
         coalesce(q.q_pending, 0) as q_pending,
         coalesce(q.q_errors, 0) as q_errors,
         coalesce(q.queued, 0) as queued,
         coalesce(p.playlists, 0) as playlists,
         coalesce(e.plays, 0) as plays,
         coalesce(e.events, 0) as events,
         coalesce(t.bytes, 0) as bytes
  from auth.users u
  left join public.approved_users a on a.user_id = u.id
  left join public.admin_users ad on ad.user_id = u.id
  left join public.rejected_users r on r.user_id = u.id
  left join (select owner_id, count(*) as tracks, coalesce(sum(file_size),0)::bigint as bytes
             from public.tracks group by owner_id) t on t.owner_id = u.id
  left join (select owner_id,
                    count(*) filter (where status in ('pending','processing')) as q_pending,
                    count(*) filter (where status = 'error') as q_errors,
                    count(*) as queued
             from public.ingest_queue group by owner_id) q on q.owner_id = u.id
  left join (select owner_id, count(*) as playlists
             from public.playlists group by owner_id) p on p.owner_id = u.id
  left join (select user_id, count(*) filter (where event = 'play') as plays, count(*) as events
             from public.track_events group by user_id) e on e.user_id = u.id
  where public.is_admin()
  order by u.created_at desc, u.id;
$$;
revoke all on function public.get_all_users() from public;
grant execute on function public.get_all_users() to authenticated;

-- ------------------------------------------------------------
-- 2. APPROVE / REVOKE / REJECT (all keep the content and the account)
-- revoke = back to the pending list, reject = no access and off the pending list
-- ------------------------------------------------------------
create or replace function public.set_approved(p_user uuid, p_approve boolean)
returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not admin'; end if;
  if p_approve then
    insert into public.approved_users(user_id, approved_by)
    values (p_user, auth.uid())
    on conflict (user_id) do nothing;
    delete from public.rejected_users where user_id = p_user;
  else
    delete from public.approved_users where user_id = p_user;
  end if;
  return true;
end $$;
revoke all on function public.set_approved(uuid, boolean) from public;
grant execute on function public.set_approved(uuid, boolean) to authenticated;

-- p_reject false = take the rejection back (the person is pending again)
create or replace function public.set_rejected(p_user uuid, p_reject boolean)
returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not admin'; end if;
  if p_reject then
    if exists (select 1 from public.admin_users where user_id = p_user) then
      raise exception 'cannot reject an admin';
    end if;
    delete from public.approved_users where user_id = p_user;
    insert into public.rejected_users(user_id, rejected_by)
    values (p_user, auth.uid())
    on conflict (user_id) do nothing;
  else
    delete from public.rejected_users where user_id = p_user;
  end if;
  return true;
end $$;
revoke all on function public.set_rejected(uuid, boolean) from public;
grant execute on function public.set_rejected(uuid, boolean) to authenticated;

-- ------------------------------------------------------------
-- 3. GRANT / REVOKE ADMIN (can never remove the last admin)
-- ------------------------------------------------------------
create or replace function public.set_admin(p_user uuid, p_make boolean)
returns boolean
language plpgsql security definer set search_path = public as $$
declare n_admins int;
begin
  if not public.is_admin() then raise exception 'not admin'; end if;
  if p_make then
    insert into public.admin_users(user_id) values (p_user)
    on conflict (user_id) do nothing;
  else
    select count(*) into n_admins from public.admin_users;
    if n_admins <= 1 then raise exception 'cannot remove the last admin'; end if;
    if p_user = auth.uid() and n_admins <= 2 then
      raise exception 'cannot remove yourself while only 2 admins remain — ask the other admin';
    end if;
    delete from public.admin_users where user_id = p_user;
  end if;
  return true;
end $$;
revoke all on function public.set_admin(uuid, boolean) from public;
grant execute on function public.set_admin(uuid, boolean) to authenticated;

-- ------------------------------------------------------------
-- 4. QUEUE RETRY (error -> pending; worker picks it up again)
-- ------------------------------------------------------------
create or replace function public.retry_queue(p_id uuid)
returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not admin'; end if;
  update public.ingest_queue
  set status = 'pending', error = null, next_retry_at = null,
      claimed_at = null, claimed_by = null, attempts = attempts + 1
  where id = p_id and status = 'error';
  return found;
end $$;
revoke all on function public.retry_queue(uuid) from public;
grant execute on function public.retry_queue(uuid) to authenticated;

-- ------------------------------------------------------------
-- 5. WORKER HEARTBEAT (is the laptop ingest actually running?)
-- ------------------------------------------------------------
create or replace function public.get_worker_status()
returns table (last_done_at timestamptz, pending bigint, stale_processing bigint,
               oldest_pending_at timestamptz, total_errors bigint)
language sql stable security definer set search_path = public as $$
  select (select max(created_at) from public.ingest_queue where status = 'done'),
         (select count(*) from public.ingest_queue where status in ('pending','processing')),
         (select count(*) from public.ingest_queue
           where status = 'processing' and claimed_at < now() - interval '15 minutes'),
         (select min(created_at) from public.ingest_queue where status = 'pending'),
         (select count(*) from public.ingest_queue where status = 'error')
  where public.is_admin();
$$;
revoke all on function public.get_worker_status() from public;
grant execute on function public.get_worker_status() to authenticated;

-- ------------------------------------------------------------
-- 6. MODERATION POLICIES (admin edit tracks, delete playlists, restore)
-- ------------------------------------------------------------
-- edit title/artist/thumbnail (spam/typo fixes)
drop policy if exists "admin update tracks" on public.tracks;
create policy "admin update tracks" on public.tracks
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- delete abusive/duplicate playlists (cascades playlist_tracks)
drop policy if exists "admin delete playlists" on public.playlists;
create policy "admin delete playlists" on public.playlists
  for delete to authenticated using (public.is_admin());

-- re-insert for trash restore
drop policy if exists "admin insert tracks" on public.tracks;
create policy "admin insert tracks" on public.tracks
  for insert to authenticated with check (public.is_admin());

-- richer trash snapshot so restore works (nullable = back-compat with old rows)
alter table public.deleted_tracks add column if not exists owner_id uuid;
alter table public.deleted_tracks add column if not exists original_url text;
alter table public.deleted_tracks add column if not exists canonical_url text;
alter table public.deleted_tracks add column if not exists extractor text;
alter table public.deleted_tracks add column if not exists thumbnail_url text;
alter table public.deleted_tracks add column if not exists duration_sec int;
alter table public.deleted_tracks add column if not exists file_size bigint;
alter table public.deleted_tracks add column if not exists file_deleted boolean not null default false;
drop policy if exists "admin update deleted" on public.deleted_tracks;
create policy "admin update deleted" on public.deleted_tracks
  for update to authenticated using (public.is_admin()) with check (public.is_admin());
-- a restored song leaves the trash (without this its entry stayed, still offering "Delete file")
drop policy if exists "admin delete deleted" on public.deleted_tracks;
create policy "admin delete deleted" on public.deleted_tracks
  for delete to authenticated using (public.is_admin());

-- ------------------------------------------------------------
-- 7. ORPHAN MP3 REPORT (files in bucket with no track row)
-- ------------------------------------------------------------
create or replace function public.get_orphan_files()
returns table (name text, bytes bigint, created timestamptz)
language sql stable security definer set search_path = public, storage as $$
  select o.name, (o.metadata->>'size')::bigint, o.created_at
  from storage.objects o
  where o.bucket_id = 'tracks'
    and public.is_admin()
    and not exists (select 1 from public.tracks t where t.storage_path = o.name)
  order by o.created_at desc
  limit 200;
$$;
revoke all on function public.get_orphan_files() from public;
grant execute on function public.get_orphan_files() to authenticated;

-- ------------------------------------------------------------
-- 8. MEASURED STORAGE + USER COUNTS on the stats view
-- (a view skips row level security, so "admins only" has to be checked inside it)
-- ------------------------------------------------------------
create or replace view public.v_admin_stats as
  select
    (select count(*) from public.tracks) as tracks_total,
    (select count(*) from public.ingest_queue where status='pending') as queue_pending,
    (select count(*) from public.ingest_queue where status='error') as queue_errors,
    (select count(*) from public.ingest_queue where status='done') as queue_done,
    (select count(*) from public.playlists) as playlists_total,
    (select count(*) from public.track_events where event='play') as plays_total,
    (select count(*) from public.track_events where event='view') as views_total,
    (select count(*) from public.track_events where event='queue') as queues_total,
    (select count(*) from auth.users) as users_total,
    (select count(*) from public.approved_users) as approved_total,
    (select coalesce(sum(file_size),0) from public.tracks) as storage_bytes
  where public.is_admin();

-- ------------------------------------------------------------
-- 9. EVENTS PER USER (signature change → drop first, then recreate)
-- p_user null = global feed (old callers unaffected)
-- email: the account's own first. The one in meta is whatever the sender wrote there.
-- ------------------------------------------------------------
drop function if exists public.get_admin_events(int);
create or replace function public.get_admin_events(p_limit int default 30, p_user uuid default null)
returns table (id uuid, track_id uuid, user_id uuid, email text, event text,
               meta jsonb, created_at timestamptz, title text, artist text)
language sql stable security definer set search_path = public as $$
  select e.id, e.track_id, e.user_id, coalesce(u.email, e.meta->>'email'),
         e.event, e.meta, e.created_at, t.title, t.artist
  from public.track_events e
  left join auth.users u on u.id = e.user_id
  left join public.tracks t on t.id = e.track_id
  where public.is_admin()
    and (p_user is null or e.user_id = p_user)
  order by e.created_at desc
  limit p_limit;
$$;
revoke all on function public.get_admin_events(int, uuid) from public;
grant execute on function public.get_admin_events(int, uuid) to authenticated;

-- leaderboard with owner (emails resolved client-side from get_all_users roster)
-- admins only: without the check anyone, even logged out, could read every title and artist here
-- NOTE: plain CREATE (not OR REPLACE): owner_id is inserted mid-column-list,
-- which Postgres rejects on replace (42P16). No DB objects depend on this view.
drop view if exists public.v_track_leaderboard;
create view public.v_track_leaderboard as
  select
    t.id, t.title, t.artist, t.extractor, t.storage_path, t.created_at, t.owner_id,
    count(*) filter (where e.event='play') as plays,
    count(*) filter (where e.event='view') as views,
    count(*) filter (where e.event='queue') as queues
  from public.tracks t
  left join public.track_events e on e.track_id = t.id
  where public.is_admin()
  group by t.id;
revoke all on public.v_track_leaderboard from anon;

-- ------------------------------------------------------------
-- 10. DELETE ACCOUNTS (fake sign-ups) WITH EVERYTHING THEY DID
-- For good: songs, links, playlists, activity, trash entries and the login itself.
-- Never an admin, and nobody with access unless p_approved is true.
-- Returns who is gone and which MP3s nobody needs any more: Supabase lets only its
-- Storage API delete files, so the admin page does that part.
-- ------------------------------------------------------------
create or replace function public.delete_users(p_users uuid[], p_approved boolean default false)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare gone uuid[]; files text[];
begin
  if not public.is_admin() then raise exception 'not admin'; end if;
  select array_agg(u.id) into gone from auth.users u
  where u.id = any(p_users)
    and not exists (select 1 from public.admin_users a where a.user_id = u.id)
    and (p_approved or not exists (select 1 from public.approved_users a where a.user_id = u.id));

  with songs as (delete from public.tracks where owner_id = any(gone) returning storage_path),
       trash as (delete from public.deleted_tracks where owner_id = any(gone) returning storage_path, file_deleted)
  select array_agg(path) into files
  from (select storage_path as path from songs
        union select storage_path from trash where not file_deleted) f;
  delete from public.track_events where user_id = any(gone);
  delete from public.ingest_queue where owner_id = any(gone);
  delete from public.playlists where owner_id = any(gone);
  delete from auth.users where id = any(gone);

  -- keep an MP3 that a song in the library, or somebody else's song in the trash, still needs
  select array_agg(f) into files from unnest(files) f
  where not exists (select 1 from public.tracks t where t.storage_path = f)
    and not exists (select 1 from public.deleted_tracks d where d.storage_path = f and not d.file_deleted);
  return jsonb_build_object('deleted', coalesce(to_jsonb(gone), '[]'), 'files', coalesce(to_jsonb(files), '[]'));
end $$;
revoke all on function public.delete_users(uuid[], boolean) from public, anon;
grant execute on function public.delete_users(uuid[], boolean) to authenticated;

-- ------------------------------------------------------------
-- 11. ONLY PEOPLE WITH ACCESS CAN ADD ANYTHING
-- Signing up is open to everyone, so a new account must not be able to queue links for
-- the laptop, add songs, make playlists or fill the activity log before it is approved.
-- ------------------------------------------------------------
-- The first versions had no login and let everyone add and delete. Make sure none of those rules is left.
drop policy if exists "anon insert tracks" on public.tracks;
drop policy if exists "anon insert queue" on public.ingest_queue;
drop policy if exists "anon delete own pending" on public.ingest_queue;
drop policy if exists "anon manage playlists" on public.playlists;
drop policy if exists "anon manage playlist_tracks" on public.playlist_tracks;
drop policy if exists "anyone can log events" on public.track_events;
drop policy if exists "authenticated manages tracks" on storage.objects; -- the MP3 files

drop policy if exists "owner insert tracks" on public.tracks;
create policy "owner insert tracks" on public.tracks
  for insert to authenticated with check (public.is_approved() and auth.uid() = owner_id);

drop policy if exists "owner insert queue" on public.ingest_queue;
create policy "owner insert queue" on public.ingest_queue
  for insert to authenticated
  with check (public.is_approved() and auth.uid() = owner_id and length(original_url) < 2048 and original_url ~ '^https?://');

drop policy if exists "owner manage playlists" on public.playlists;
create policy "owner manage playlists" on public.playlists
  for all to authenticated
  using (auth.uid() = owner_id)
  with check (public.is_approved() and auth.uid() = owner_id and length(name) > 0 and length(name) < 100);

drop policy if exists "auth can log events" on public.track_events;
create policy "auth can log events" on public.track_events
  for insert to authenticated with check (public.is_approved() and auth.uid() = user_id);

-- let the API see the new functions right away
notify pgrst, 'reload schema';
