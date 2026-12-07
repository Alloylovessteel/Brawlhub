-- Egress/storage streamlining: remove the full player profile blob and keep a small
-- scalar for features that need it (auto-role brawler count).
alter table public.players
  add column if not exists brawler_count integer;

comment on column public.players.brawler_count is
  'Number of brawlers owned (derived from official profile); replaces storing full profile_extra.brawlers.';

alter table public.players
  drop column if exists profile_extra;

-- Snapshot/player history retention support: keep only recent rows via app job; index helps.
create index if not exists idx_player_snapshots_captured_at on public.player_snapshots (captured_at);
create index if not exists idx_club_snapshots_captured_at on public.club_snapshots (captured_at);