-- Per-server feature switches. Missing key = OFF (opt-in).
-- 0080 because 0077 was used by ledger hardening.
ALTER TABLE public.guild_settings
  ADD COLUMN IF NOT EXISTS feature_flags jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN public.guild_settings.feature_flags IS
  'Per-guild module switches. Missing/false = disabled. Keys are defined by the bot feature-flag registry.';
