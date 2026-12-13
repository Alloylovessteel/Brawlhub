-- Retire the competition feature.
--
-- Competitions were a self-contained product surface (create/join/submit/end)
-- with append-only submission evidence. They are unrelated to the stored
-- official-API history, so remove the tables and the lifecycle RPCs that only
-- the competition service called.
--
-- The snapshot-retention RPC from 0074 skipped snapshots quoted by competition
-- evidence. With that evidence gone, restore plain retention so the daily job
-- keeps working after the tables are dropped.

DROP TABLE IF EXISTS public.competition_submissions;
DROP TABLE IF EXISTS public.competition_entries;
DROP TABLE IF EXISTS public.competitions;

DROP FUNCTION IF EXISTS public.push_competition_entries(uuid, integer, timestamptz, uuid);
DROP FUNCTION IF EXISTS public.push_finalize_competition_baselines(uuid);
DROP FUNCTION IF EXISTS public.push_competition_standings(uuid, integer, timestamptz, uuid);
DROP FUNCTION IF EXISTS public.push_competition_entry_counts(uuid[]);
DROP FUNCTION IF EXISTS public.push_submit_result(uuid, uuid, uuid, integer);
DROP FUNCTION IF EXISTS public.push_end_competition(uuid, uuid);
DROP FUNCTION IF EXISTS public.push_join_competition(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS public.push_create_competition(text, text, timestamptz, timestamptz, uuid, integer, uuid);
DROP FUNCTION IF EXISTS public.push_can_manage_competition(uuid, uuid);
DROP FUNCTION IF EXISTS public.push_submissions_immutable();
DROP FUNCTION IF EXISTS public.has_competition_access(uuid, uuid);
DROP FUNCTION IF EXISTS brawlhub_private.has_competition_access(uuid, uuid);

CREATE OR REPLACE FUNCTION public.purge_old_snapshots(p_cutoff timestamptz)
RETURNS TABLE (
  club_snapshots integer,
  player_snapshots integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club integer := 0;
  v_player integer := 0;
BEGIN
  DELETE FROM public.club_snapshots
   WHERE captured_at < p_cutoff;
  GET DIAGNOSTICS v_club = ROW_COUNT;

  DELETE FROM public.player_snapshots
   WHERE captured_at < p_cutoff;
  GET DIAGNOSTICS v_player = ROW_COUNT;

  RETURN QUERY SELECT v_club, v_player;
END;
$$;

REVOKE ALL ON FUNCTION public.purge_old_snapshots(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.purge_old_snapshots(timestamptz) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_old_snapshots(timestamptz) TO service_role;

COMMENT ON FUNCTION public.purge_old_snapshots(timestamptz) IS
  'Deletes club and player snapshots older than the cutoff and returns deleted counts.';

-- Custom roles may still carry the retired permission. Drop it from existing
-- rows and tighten the allowed-permission constraint.
UPDATE public.guild_custom_roles
   SET permissions = array_remove(permissions, 'competitions:manage')
 WHERE 'competitions:manage' = ANY (permissions);

ALTER TABLE public.guild_custom_roles
  DROP CONSTRAINT IF EXISTS guild_custom_roles_permissions_check;

ALTER TABLE public.guild_custom_roles
  ADD CONSTRAINT guild_custom_roles_permissions_check CHECK (
    permissions <@ ARRAY[
      'clubs:read',
      'clubs:write',
      'players:read',
      'sync:run',
      'members:verify',
      'staff:manage',
      'blacklists:manage',
      'audit:read',
      'notifications:send'
    ]::text[]
  );
