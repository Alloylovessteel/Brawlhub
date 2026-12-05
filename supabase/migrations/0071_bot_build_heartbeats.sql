-- Build heartbeat for the running bot.
--
-- A single logical row records the application version, validated build commit
-- and process start time of the most recent bot process. This makes "which
-- build is deployed?" answerable from the database when the container itself
-- is not directly reachable. Only one bot instance runs at a time (cluster
-- lock), so the row is upserted rather than accumulating per boot.
SET search_path = public;

CREATE TABLE IF NOT EXISTS public.bot_build_heartbeats (
  id text PRIMARY KEY,
  application_version text NOT NULL,
  build_commit text NULL,
  instance_id text NULL,
  started_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.bot_build_heartbeats ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.bot_build_heartbeats FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.bot_build_heartbeats TO service_role;

COMMENT ON TABLE public.bot_build_heartbeats IS
  'Latest bot build and process start time, written once per startup. Service-role only.';
