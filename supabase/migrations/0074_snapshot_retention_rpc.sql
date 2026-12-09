-- Snapshot retention that respects immutable competition evidence.
--
-- `competition_submissions.verified_snapshot_id` references player snapshots
-- with ON DELETE SET NULL, but the same row has a CHECK constraint requiring a
-- non-null snapshot whenever the submission is `verified`. A plain retention
-- DELETE therefore fails the whole run as soon as one verified submission is
-- older than the snapshot window. Submissions are append-only, so the
-- referenced snapshots must be kept forever.
--
-- This service-role helper deletes only unreferenced player snapshots and
-- returns row counts without sending deleted rows back to the bot (egress).

CREATE INDEX IF NOT EXISTS idx_competition_submissions_verified_snapshot
  ON public.competition_submissions (verified_snapshot_id)
  WHERE verified_snapshot_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_competition_entries_baseline_snapshot
  ON public.competition_entries (baseline_snapshot_id)
  WHERE baseline_snapshot_id IS NOT NULL;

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

  -- Keep snapshots quoted by append-only competition evidence. Deleting them
  -- would violate competition_submissions_verification_check, and the
  -- baseline reference backs long-running competition scoring.
  DELETE FROM public.player_snapshots s
   WHERE s.captured_at < p_cutoff
     AND NOT EXISTS (
       SELECT 1
         FROM public.competition_submissions submission
        WHERE submission.verified_snapshot_id = s.id
     )
     AND NOT EXISTS (
       SELECT 1
         FROM public.competition_entries entry
        WHERE entry.baseline_snapshot_id = s.id
     );
  GET DIAGNOSTICS v_player = ROW_COUNT;

  RETURN QUERY SELECT v_club, v_player;
END;
$$;

REVOKE ALL ON FUNCTION public.purge_old_snapshots(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.purge_old_snapshots(timestamptz) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_old_snapshots(timestamptz) TO service_role;

COMMENT ON FUNCTION public.purge_old_snapshots(timestamptz) IS
  'Deletes snapshots older than the cutoff while preserving rows referenced by append-only competition evidence; returns deleted counts.';
