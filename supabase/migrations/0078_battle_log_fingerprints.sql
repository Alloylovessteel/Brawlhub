-- Battle-log change fingerprints.
--
-- Every sync re-offered each player's full recent battle log to the deduped
-- player_battles write. The unique index discarded the duplicates, but the
-- request body and database conflict checks still happened, which was a major
-- source of log-ingestion volume.
--
-- Store a hash of the last collected battle-key set per player. When the
-- official log is unchanged, the collector skips the write path entirely. Any
-- new, removed or late-arriving battle changes the key set and forces a normal
-- offer. The column is shared across guilds because a battle log belongs to a
-- player, not a server.

ALTER TABLE public.players
  ADD COLUMN IF NOT EXISTS battle_log_fingerprint text;

COMMENT ON COLUMN public.players.battle_log_fingerprint IS
  'Hash of the last collected battle-log key set; an unchanged log skips the deduped write.';

-- Advance both battle-log markers for a batch of players in one write. The
-- fingerprint is stored even when no battle timestamp advances (for example a
-- rolling API window that drops an old battle), while GREATEST keeps
-- last_battle_at monotonic and safe to retry.
CREATE OR REPLACE FUNCTION public.set_player_battle_log_state(p_updates jsonb)
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH input AS (
    SELECT (item->>'player_id')::uuid AS player_id,
           NULLIF(item->>'last_battle_at', '')::timestamptz AS last_battle_at,
           NULLIF(item->>'battle_log_fingerprint', '') AS battle_log_fingerprint
      FROM jsonb_array_elements(COALESCE(p_updates, '[]'::jsonb)) AS item
  ),
  updated AS (
    UPDATE public.players p
       SET last_battle_at = GREATEST(p.last_battle_at, i.last_battle_at),
           battle_log_fingerprint = COALESCE(i.battle_log_fingerprint, p.battle_log_fingerprint)
      FROM input i
     WHERE p.id = i.player_id
       AND (
         (i.battle_log_fingerprint IS NOT NULL
           AND p.battle_log_fingerprint IS DISTINCT FROM i.battle_log_fingerprint)
         OR (i.last_battle_at IS NOT NULL
           AND (p.last_battle_at IS NULL OR p.last_battle_at < i.last_battle_at))
       )
    RETURNING 1
  )
  SELECT count(*)::integer FROM updated;
$$;

REVOKE ALL ON FUNCTION public.set_player_battle_log_state(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.set_player_battle_log_state(jsonb) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_player_battle_log_state(jsonb) TO service_role;

COMMENT ON FUNCTION public.set_player_battle_log_state(jsonb) IS
  'Advance players.last_battle_at and store battle_log_fingerprint for a batch of {player_id, last_battle_at, battle_log_fingerprint} entries.';
