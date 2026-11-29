-- Additive: unverified-role and verification-log-channel settings for BrawlTools parity.
-- guild_settings.primary_club_id remains untouched. Migrations 0001-0065 remain untouched.

ALTER TABLE public.guild_settings
  ADD COLUMN IF NOT EXISTS unverified_role_id text,
  ADD COLUMN IF NOT EXISTS verification_log_channel_id text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.guild_settings'::regclass
      AND conname = 'guild_settings_unverified_role_id_check'
  ) THEN
    ALTER TABLE public.guild_settings
      ADD CONSTRAINT guild_settings_unverified_role_id_check
      CHECK (unverified_role_id IS NULL OR unverified_role_id ~ '^[0-9]{17,20}$');
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.guild_settings'::regclass
      AND conname = 'guild_settings_verification_log_channel_id_check'
  ) THEN
    ALTER TABLE public.guild_settings
      ADD CONSTRAINT guild_settings_verification_log_channel_id_check
      CHECK (verification_log_channel_id IS NULL OR verification_log_channel_id ~ '^[0-9]{17,20}$');
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.guild_settings'::regclass
      AND conname = 'guild_settings_unverified_verified_role_distinct_check'
  ) THEN
    ALTER TABLE public.guild_settings
      ADD CONSTRAINT guild_settings_unverified_verified_role_distinct_check
      CHECK (
        unverified_role_id IS NULL
        OR verified_role_id IS NULL
        OR unverified_role_id <> verified_role_id
      );
  END IF;
END $$;

COMMENT ON COLUMN public.guild_settings.unverified_role_id IS
  'Discord role assigned to members who are not yet BrawlHub-verified in this guild.';
COMMENT ON COLUMN public.guild_settings.verification_log_channel_id IS
  'Discord channel for verification operator notices; falls back to verification/announcement channels when unset.';

-- Extend 0028 role-kind checks to include the unverified verification role kind.
-- 0028 is not edited; this migration replaces the existing check constraints additively.
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'guild_auto_role_configs'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%role_kind%'
      AND pg_get_constraintdef(con.oid) LIKE '%verify%'
  LOOP
    EXECUTE format('ALTER TABLE public.guild_auto_role_configs DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE public.guild_auto_role_configs
  ADD CONSTRAINT guild_auto_role_configs_role_kind_check CHECK (role_kind IN (
    'verify', 'unverified', 'trophy', 'solo_win', 'duo_win', 'vs_win',
    'brawler', 'level', 'ranked', 'club', 'fame'
  ));

DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'guild_managed_roles'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%role_kind%'
      AND pg_get_constraintdef(con.oid) LIKE '%verify%'
  LOOP
    EXECUTE format('ALTER TABLE public.guild_managed_roles DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE public.guild_managed_roles
  ADD CONSTRAINT guild_managed_roles_role_kind_check CHECK (role_kind IN (
    'verify', 'unverified', 'trophy', 'solo_win', 'duo_win', 'vs_win',
    'brawler', 'level', 'ranked', 'club', 'fame'
  ));

DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'guild_role_assignments'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%source_kind%'
      AND pg_get_constraintdef(con.oid) LIKE '%verify%'
  LOOP
    EXECUTE format('ALTER TABLE public.guild_role_assignments DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE public.guild_role_assignments
  ADD CONSTRAINT guild_role_assignments_source_kind_check CHECK (source_kind IN (
    'verify', 'unverified', 'trophy', 'solo_win', 'duo_win', 'vs_win',
    'brawler', 'level', 'ranked', 'club', 'fame'
  ));

NOTIFY pgrst, 'reload schema';
