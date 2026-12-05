-- Sync batching helpers.
--
-- The scheduled sync used to read the latest snapshot digest (and its run
-- status) once per player and once per club. At 256 players that is hundreds of
-- PostgREST round trips per run, which is the dominant source of Supabase
-- egress and log volume. These service-role-only functions return one digest
-- row per requested entity, so the bot can batch the reads by id list.

CREATE OR REPLACE FUNCTION public.latest_club_snapshot_hashes(
  p_club_ids uuid[]
)
RETURNS TABLE (
  club_id uuid,
  payload_hash text,
  run_status text,
  member_count integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT DISTINCT ON (s.club_id)
         s.club_id,
         s.payload_hash,
         r.status AS run_status,
         s.member_count
    FROM public.club_snapshots s
    LEFT JOIN public.sync_runs r ON r.id = s.sync_run_id
   WHERE s.club_id = ANY (p_club_ids)
   ORDER BY s.club_id, s.captured_at DESC, s.id DESC;
$$;

CREATE OR REPLACE FUNCTION public.latest_player_snapshot_hashes(
  p_player_ids uuid[]
)
RETURNS TABLE (
  player_id uuid,
  payload_hash text,
  run_status text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT DISTINCT ON (s.player_id)
         s.player_id,
         s.payload_hash,
         r.status AS run_status
    FROM public.player_snapshots s
    LEFT JOIN public.sync_runs r ON r.id = s.sync_run_id
   WHERE s.player_id = ANY (p_player_ids)
   ORDER BY s.player_id, s.captured_at DESC, s.id DESC;
$$;

-- Advance players.last_battle_at for a whole batch at once. GREATEST keeps the
-- function idempotent and harmless if another sync (or live tracking) already
-- stored a newer battle, so the caller can retry safely.
CREATE OR REPLACE FUNCTION public.set_player_last_battle_at(
  p_updates jsonb
)
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH input AS (
    SELECT (item->>'player_id')::uuid AS player_id,
           (item->>'last_battle_at')::timestamptz AS last_battle_at
      FROM jsonb_array_elements(COALESCE(p_updates, '[]'::jsonb)) AS item
  ),
  updated AS (
    UPDATE public.players p
       SET last_battle_at = GREATEST(p.last_battle_at, i.last_battle_at)
      FROM input i
     WHERE p.id = i.player_id
       AND (p.last_battle_at IS NULL OR p.last_battle_at < i.last_battle_at)
    RETURNING 1
  )
  SELECT count(*)::integer FROM updated;
$$;

REVOKE ALL ON FUNCTION public.latest_club_snapshot_hashes(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.latest_club_snapshot_hashes(uuid[]) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.latest_club_snapshot_hashes(uuid[]) TO service_role;

REVOKE ALL ON FUNCTION public.latest_player_snapshot_hashes(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.latest_player_snapshot_hashes(uuid[]) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.latest_player_snapshot_hashes(uuid[]) TO service_role;

REVOKE ALL ON FUNCTION public.set_player_last_battle_at(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.set_player_last_battle_at(jsonb) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_player_last_battle_at(jsonb) TO service_role;

COMMENT ON FUNCTION public.latest_club_snapshot_hashes(uuid[]) IS
  'Latest club snapshot digest, run status and member count for a batch of club ids; keeps sync at one read per chunk instead of one per club.';

COMMENT ON FUNCTION public.latest_player_snapshot_hashes(uuid[]) IS
  'Latest player snapshot digest and run status for a batch of player ids; keeps sync at one read per chunk instead of one per player.';

COMMENT ON FUNCTION public.set_player_last_battle_at(jsonb) IS
  'Advance players.last_battle_at for a batch of {player_id, last_battle_at} entries; one write per chunk instead of one per player.';
