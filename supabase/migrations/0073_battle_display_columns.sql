-- Battle history no longer needs the full official payload. Store the two
-- small display fields it actually renders so raw JSON can stay empty.
alter table public.player_battles
  add column if not exists brawler_name text;

alter table public.player_battles
  add column if not exists star_player_name text;

comment on column public.player_battles.brawler_name is
  'Brawler the tracked player used in this battle (derived from official payload).';

comment on column public.player_battles.star_player_name is
  'Star player name for this battle (derived from official payload).';

comment on column public.player_battles.raw is
  'Full official payload, only written when STORE_BATTLE_RAW=true. Empty object otherwise.';
