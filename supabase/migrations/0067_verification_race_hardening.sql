-- Cross-process hardening for verification and Discord-derived role adoption.
--
-- Bot processes currently serialize verification with an in-process promise
-- chain. That cannot stop two bot processes (or a restart overlapping an old
-- process) from racing the same player tag. These RPCs use the existing runtime
-- lease table for short, owner-tagged operation leases, and pin the main-account
-- switch to one advisory lock for the profile.

CREATE OR REPLACE FUNCTION public.acquire_bot_operation_lease(
  p_lease_kind text,
  p_scope text,
  p_owner_id text,
  p_ttl_ms integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
  v_ttl_ms integer;
BEGIN
  IF p_lease_kind IS NULL OR p_lease_kind !~ '^[a-z][a-z0-9-]{1,40}$' THEN
    RETURN false;
  END IF;
  IF p_scope IS NULL OR btrim(p_scope) = '' OR length(p_scope) > 512 THEN
    RETURN false;
  END IF;
  IF p_owner_id IS NULL OR btrim(p_owner_id) = '' OR length(p_owner_id) > 128 THEN
    RETURN false;
  END IF;

  v_ttl_ms := least(greatest(coalesce(p_ttl_ms, 0), 1000), 600000);

  INSERT INTO public.guild_runtime_leases (
    lease_kind, scope, owner_id, acquired_at, expires_at, released_at
  )
  VALUES (
    p_lease_kind,
    p_scope,
    p_owner_id,
    v_now,
    v_now + make_interval(secs => (v_ttl_ms::double precision / 1000.0)),
    NULL
  )
  ON CONFLICT (lease_kind, scope) DO UPDATE
     SET owner_id = EXCLUDED.owner_id,
         acquired_at = v_now,
         expires_at = EXCLUDED.expires_at,
         released_at = NULL
   WHERE public.guild_runtime_leases.owner_id = EXCLUDED.owner_id
      OR public.guild_runtime_leases.released_at IS NOT NULL
      OR public.guild_runtime_leases.expires_at <= v_now;

  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_bot_operation_lease(
  p_lease_kind text,
  p_scope text,
  p_owner_id text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_lease_kind IS NULL OR p_scope IS NULL OR p_owner_id IS NULL THEN
    RETURN false;
  END IF;

  UPDATE public.guild_runtime_leases
     SET released_at = now()
   WHERE lease_kind = p_lease_kind
     AND scope = p_scope
     AND owner_id = p_owner_id
     AND released_at IS NULL;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.acquire_bot_operation_lease(text, text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.acquire_bot_operation_lease(text, text, text, integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_bot_operation_lease(text, text, text, integer) TO service_role;

REVOKE ALL ON FUNCTION public.release_bot_operation_lease(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.release_bot_operation_lease(text, text, text) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_bot_operation_lease(text, text, text) TO service_role;

-- Re-declare the main-account switch with a per-profile advisory lock. The
-- demotion/promotion pair was already one transaction; the lock also prevents
-- two concurrent switches from interleaving their reads with another profile
-- change that promotes a different account.
CREATE OR REPLACE FUNCTION public.set_player_verification_main(
  p_profile_id uuid,
  p_player_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('verification:set-main:' || p_profile_id::text));

  IF NOT EXISTS (
    SELECT 1
      FROM public.player_verifications
     WHERE profile_id = p_profile_id
       AND player_id = p_player_id
       AND status = 'active'
  ) THEN
    RETURN false;
  END IF;

  UPDATE public.player_verifications
     SET is_main = false
   WHERE profile_id = p_profile_id
     AND status = 'active'
     AND is_main;

  UPDATE public.player_verifications
     SET is_main = true
   WHERE profile_id = p_profile_id
     AND player_id = p_player_id
     AND status = 'active';

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.set_player_verification_main(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.set_player_verification_main(uuid, uuid) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_player_verification_main(uuid, uuid) TO service_role;

-- Discord-derived grants are adopted at OAuth callback and rechecked during
-- session validation/gateway events. Keep a short, profile-scoped adoption
-- history so a role flapping loop cannot continuously rewrite permissions.
CREATE TABLE IF NOT EXISTS public.discord_grant_adoption_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  profile_id uuid NOT NULL REFERENCES public.profiles (id) ON DELETE CASCADE,
  grant_count integer NOT NULL CHECK (grant_count >= 0 AND grant_count <= 500),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_discord_grant_adoption_events_profile_created
  ON public.discord_grant_adoption_events (profile_id, created_at);

ALTER TABLE public.discord_grant_adoption_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.discord_grant_adoption_events FROM anon, authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE public.discord_grant_adoption_events TO service_role;

CREATE OR REPLACE FUNCTION public.consume_discord_grant_adoption(
  p_profile_id uuid,
  p_grant_count integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer;
  v_window_start timestamptz := now() - interval '5 minutes';
BEGIN
  IF p_profile_id IS NULL OR p_grant_count IS NULL
     OR p_grant_count < 0 OR p_grant_count > 500 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_request');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('discord-grant-adoption:' || p_profile_id::text));

  DELETE FROM public.discord_grant_adoption_events
   WHERE created_at < now() - interval '1 day';

  SELECT count(*) INTO v_count
    FROM public.discord_grant_adoption_events
   WHERE profile_id = p_profile_id
     AND created_at >= v_window_start;

  IF v_count >= 12 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'rate_limited');
  END IF;

  INSERT INTO public.discord_grant_adoption_events (profile_id, grant_count)
  VALUES (p_profile_id, p_grant_count);

  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION public.consume_discord_grant_adoption(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.consume_discord_grant_adoption(uuid, integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_discord_grant_adoption(uuid, integer) TO service_role;

-- Discord-derived grants are adopted at OAuth callback. Validate every incoming
-- mapping before deleting any existing Discord-sourced row, so a malformed or
-- oversized payload cannot partially rewrite a user's permissions.
CREATE OR REPLACE FUNCTION public.refresh_discord_role_grants(
  p_profile_id uuid,
  p_grants jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_grant jsonb;
  v_scope text;
  v_role text;
  v_club_raw text;
  v_club_id uuid;
  v_key text;
  v_seen text[] := ARRAY[]::text[];
  v_adoption jsonb;
BEGIN
  IF p_profile_id IS NULL
     OR jsonb_typeof(p_grants) IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_grants) > 500 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_grants');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_profile_id) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'unknown_profile');
  END IF;

  FOR v_grant IN SELECT value FROM jsonb_array_elements(p_grants) LOOP
    IF jsonb_typeof(v_grant) IS DISTINCT FROM 'object' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'invalid_grants');
    END IF;

    v_scope := NULLIF(btrim(v_grant->>'scope'), '');
    v_role := NULLIF(btrim(v_grant->>'role'), '');
    IF v_scope IS NULL OR v_scope NOT IN ('global', 'club')
       OR v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'staff', 'member') THEN
      RETURN jsonb_build_object('ok', false, 'code', 'invalid_grants');
    END IF;

    IF v_scope = 'global' THEN
      IF NULLIF(btrim(coalesce(v_grant->>'clubId', '')), '') IS NOT NULL THEN
        RETURN jsonb_build_object('ok', false, 'code', 'invalid_grants');
      END IF;
      v_club_id := NULL;
    ELSE
      v_club_raw := NULLIF(btrim(coalesce(v_grant->>'clubId', '')), '');
      IF v_club_raw IS NULL
         OR v_club_raw !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$' THEN
        RETURN jsonb_build_object('ok', false, 'code', 'invalid_grants');
      END IF;
      v_club_id := v_club_raw::uuid;
      IF NOT EXISTS (
        SELECT 1
          FROM public.clubs
         WHERE id = v_club_id
           AND archived_at IS NULL
      ) THEN
        RETURN jsonb_build_object('ok', false, 'code', 'unknown_club');
      END IF;
    END IF;

    v_key := v_scope || ':' || coalesce(v_club_id::text, '');
    IF v_key = ANY(v_seen) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'duplicate_grant');
    END IF;
    v_seen := array_append(v_seen, v_key);
  END LOOP;

  -- Throttle only validated adoptions. A rejected rate-limit request must not
  -- delete or rewrite any existing grant row.
  v_adoption := public.consume_discord_grant_adoption(
    p_profile_id,
    jsonb_array_length(p_grants)
  );
  IF (v_adoption->>'ok')::boolean IS DISTINCT FROM true THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', coalesce(v_adoption->>'code', 'rate_limited')
    );
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('refresh_discord_role_grants:' || p_profile_id::text));

  DELETE FROM public.user_roles r
   WHERE r.user_id = p_profile_id
     AND r.source = 'discord'
     AND NOT EXISTS (
       SELECT 1
         FROM jsonb_array_elements(p_grants) supplied
        WHERE supplied->>'scope' = r.scope
          AND NULLIF(supplied->>'clubId', '')::uuid IS NOT DISTINCT FROM r.club_id
     );

  FOR v_grant IN SELECT value FROM jsonb_array_elements(p_grants) LOOP
    v_scope := v_grant->>'scope';
    v_club_id := NULLIF(v_grant->>'clubId', '')::uuid;
    IF v_scope = 'global' THEN
      v_club_id := NULL;
    END IF;

    INSERT INTO public.user_roles (user_id, scope, club_id, role, source, granted_by)
    VALUES (p_profile_id, v_scope, v_club_id, v_grant->>'role', 'discord', NULL)
    ON CONFLICT (user_id, scope, club_id) DO UPDATE
       SET role = EXCLUDED.role,
           source = EXCLUDED.source,
           granted_by = EXCLUDED.granted_by
     WHERE public.user_roles.source = 'discord';
  END LOOP;

  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_discord_role_grants(uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.refresh_discord_role_grants(uuid, jsonb) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_discord_role_grants(uuid, jsonb) TO service_role;

COMMENT ON FUNCTION public.acquire_bot_operation_lease(text, text, text, integer) IS
  'Atomically acquire a short, owner-tagged bot operation lease without exposing the table to clients.';
COMMENT ON FUNCTION public.release_bot_operation_lease(text, text, text) IS
  'Release a bot operation lease only when the caller owns it.';
COMMENT ON FUNCTION public.consume_discord_grant_adoption(uuid, integer) IS
  'Record a bounded Discord grant adoption and reject profiles exceeding the rolling window.';
COMMENT ON FUNCTION public.set_player_verification_main(uuid, uuid) IS
  'Atomically demote the active main and promote the requested active link for one profile, serialized per profile.';
COMMENT ON FUNCTION public.refresh_discord_role_grants(uuid, jsonb) IS
  'Validate and reconcile bounded, unique Discord-derived grants without touching manual grants.';

NOTIFY pgrst, 'reload schema';
