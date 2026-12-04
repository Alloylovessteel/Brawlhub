-- Per-club nickname prefixes. A verified member's current club prefix takes
-- precedence over the guild-wide nickname_prefix default. Club ids reference
-- the guild-scoped registered clubs table, so a server can only configure
-- clubs it actually tracks. Prefixes are service-role only: users must never
-- be able to inject control characters or formatting into managed nicknames.

SET search_path = public;

CREATE TABLE IF NOT EXISTS public.guild_club_nickname_prefixes (
  guild_id text NOT NULL,
  club_id uuid NOT NULL REFERENCES public.clubs(id) ON DELETE CASCADE,
  prefix text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, club_id),
  CONSTRAINT guild_club_nickname_prefixes_prefix_check CHECK (
    char_length(btrim(prefix)) BETWEEN 1 AND 16
    AND prefix !~ '[[:cntrl:]]'
  )
);

CREATE INDEX IF NOT EXISTS idx_guild_club_nickname_prefixes_guild
  ON public.guild_club_nickname_prefixes (guild_id);

ALTER TABLE public.guild_club_nickname_prefixes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.guild_club_nickname_prefixes FROM anon, authenticated;
GRANT ALL ON TABLE public.guild_club_nickname_prefixes TO service_role;

DROP TRIGGER IF EXISTS trg_guild_club_nickname_prefixes_updated_at
  ON public.guild_club_nickname_prefixes;
CREATE TRIGGER trg_guild_club_nickname_prefixes_updated_at
  BEFORE UPDATE ON public.guild_club_nickname_prefixes
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

COMMENT ON TABLE public.guild_club_nickname_prefixes IS
  'Guild-scoped per-club nickname prefixes. A verified member''s current club prefix overrides guild_settings.nickname_prefix.';
COMMENT ON COLUMN public.guild_club_nickname_prefixes.prefix IS
  'Club-tag prefix prepended to verified player names in Discord nicknames; stored verbatim, including brackets.';
