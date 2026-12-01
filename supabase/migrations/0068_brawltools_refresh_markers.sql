-- Persistent throttle markers for optional BrawlTools enrichment of the live
-- trophy digest. Official sync and stored snapshots stay authoritative; this
-- table only records when a club's roster gap-fill was last attempted and last
-- succeeded, so the cadence survives bot restarts and multiple instances.
--
-- last_success_at drives the long (default 4h) cooldown. last_attempt_at drives
-- the short (default 15m) retry cooldown after a failed or rate-limited lookup,
-- so one transient failure does not cost a whole 4h window.
CREATE TABLE IF NOT EXISTS public.brawltools_refresh_markers (
  club_tag text PRIMARY KEY,
  last_success_at timestamptz NULL,
  last_attempt_at timestamptz NOT NULL
);

ALTER TABLE public.brawltools_refresh_markers ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.brawltools_refresh_markers FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.brawltools_refresh_markers TO service_role;
