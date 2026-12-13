-- The migration runner creates its own ledger table in the exposed public
-- schema. Supabase's default privileges can expose a new public table to
-- anon/authenticated over PostgREST, which would let clients read or edit the
-- recorded migration versions and checksums.
--
-- Harden the ledger the same way the trusted-only tables are hardened. The
-- service role keeps access so db:status can fall back to REST when direct
-- PostgreSQL is unavailable.

ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.schema_migrations TO service_role;
