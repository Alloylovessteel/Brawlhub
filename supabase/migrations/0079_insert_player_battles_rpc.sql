-- Count-only battle-log insert.
--
-- The previous write path upserted a chunk and asked PostgREST to return every
-- inserted row id. The caller only needs the inserted count for its summary and
-- sync result, so returning rows multiplied the response size for every new
-- battle. This function performs the same deduped insert and returns just the
-- number of rows that were actually inserted.
--
-- The unique constraint (player_id, battle_key) makes the insert idempotent, so
-- a retry after an uncertain response is safe.

CREATE OR REPLACE FUNCTION public.insert_player_battles(p_rows jsonb)
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH input AS (
    SELECT (entry->>'player_id')::uuid AS player_id,
           NULLIF(entry->>'sync_run_id', '')::uuid AS sync_run_id,
           (entry->>'battle_time')::timestamptz AS battle_time,
           entry->>'battle_key' AS battle_key,
           NULLIF(entry->>'mode', '') AS mode,
           NULLIF(entry->>'map', '') AS map,
           NULLIF(entry->>'battle_type', '') AS battle_type,
           NULLIF(entry->>'result', '') AS result,
           NULLIF(entry->>'trophy_change', '')::integer AS trophy_change,
           NULLIF(entry->>'brawler_name', '') AS brawler_name,
           NULLIF(entry->>'star_player_name', '') AS star_player_name,
           COALESCE(entry->'raw', '{}'::jsonb) AS raw
      FROM jsonb_array_elements(COALESCE(p_rows, '[]'::jsonb)) AS entry
  ),
  inserted AS (
    INSERT INTO public.player_battles (
      player_id,
      sync_run_id,
      battle_time,
      battle_key,
      mode,
      map,
      battle_type,
      result,
      trophy_change,
      brawler_name,
      star_player_name,
      raw
    )
    SELECT player_id,
           sync_run_id,
           battle_time,
           battle_key,
           mode,
           map,
           battle_type,
           result,
           trophy_change,
           brawler_name,
           star_player_name,
           raw
      FROM input
    ON CONFLICT (player_id, battle_key) DO NOTHING
    RETURNING 1
  )
  SELECT count(*)::integer FROM inserted;
$$;

REVOKE ALL ON FUNCTION public.insert_player_battles(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.insert_player_battles(jsonb) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.insert_player_battles(jsonb) TO service_role;

COMMENT ON FUNCTION public.insert_player_battles(jsonb) IS
  'Deduped player_battles insert for a batch of rows; returns the inserted count instead of every inserted row.';
