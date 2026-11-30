# Discord slash-command migration

BrawlHub now registers **9 top-level slash commands** instead of **42**: `/clubs`, `/me`, `/player`, `/members`, `/verify`, `/fn`, `/settings`, `/competition` and `/help`. The change affects the Discord slash-command picker only. The underlying features, permissions, data sources and message components are unchanged.

## What members need to know

- Retired top-level names no longer appear in Discord’s slash-command picker. Use the replacement paths below.
- Buttons and select menus on existing messages still work. Their custom IDs—including guild IDs, nonces, pagination state and the `club-overview` toggle/done controls—are unchanged, so old messages do not need to be reposted.
- New player components use the clean `player:` prefix and new verification components use `verify:`; both are translated internally to the original handlers. All old prefixes remain live aliases.
- Every component click still re-runs actor binding, guild binding, verification checks and permission checks through the original handler.
- `/player` stays public. The absorbed brawler views remain verification-gated under `/me brawlers`.
- `/verify links set` is the staff-only replacement for `/tag-set` and still writes the global `members:verify` override.
- Reports remain scheduled auto-posts. They are not posted immediately when the bot starts.
- Scheduled club logs post two distinct outputs: trophy-progression digests once per completed window (daily/weekly/season at 00:00 UTC) and a separate Members & Roles event log for joins, leaves and leadership changes. `/clubs clublogs preview` can still post the combined full-page PNG on demand.
- BrawlTools may enrich club overviews, player cards and scheduled trophy digests when configured, but official Brawl Stars API data and stored official sync data stay primary. Snapshot collection remains unchanged; all club-log renderers stay local, with BrawlTools supplying only scheduled-digest deltas that stored boundary snapshots cannot prove.
- Sync and verification completion notices are posted as mention-safe embeds to the guild’s configured announcement or verification channel.
- Blacklist commands remain disabled and unregistered.

## Current 9 commands and the retired names they replace

| Current command | Retired top-level command(s) now found here |
| --- | --- |
| `/clubs` | `/club`, `/clubs`, `/club-members`, `/club-leaderboard`, `/club-log`, `/club-history`, `/club-compare`, `/view`, `/club-overview`, `/clublogs`, `/register-club`, `/remove-club`, `/leaderboard`, `/events` |
| `/me` | `/me profile` opens Start/Brawlers/Activity/History/Season/Accounts pages and renders the BrawlTools-style Classic Player card as a text embed on Start (no PNG attachment); `/me image` posts a public player image with a clickable preset dropdown, and `/me chart` posts stored/BrawlTools charts; `/brawlers`, `/brawler` → `/me brawlers list|detail` |
| `/player` | `/player-history`, `/player-battles`, `/player-clubs`, `/player-compare`, plus ranked/trophy/push/best-performance views |
| `/members` | `/members`, `/member-history`, `/member-search` (roster, history and player/discord searches only) |
| `/verify` | `/verify`, `/account verify`, `/unverify-one`, `/unverify-all`, `/delete-me`, `/tag-set` → `/verify links set` |
| `/fn` | `/fn`, `/club-roles` → `/fn club-roles view|setup|set|clear|refresh|me` |
| `/settings` | `/settings`, `/sync`, `/inactivity`, `/audit`, `/auto` → `/settings automation setup`, `/update` → `/settings refresh-roles` |
| `/competition` | `/competition` (unchanged) |
| `/help` | `/help`, `/info`, `/ping`, `/staff` → `/help staff overview|list` |

## Detailed replacement paths

### Club commands

| Before | Use instead |
| --- | --- |
| `/club tag:…` | `/clubs details tag:…` |
| `/clubs` | `/clubs overview` |
| `/club-members tag:…` | `/clubs members tag:…` |
| `/club-leaderboard …` | `/clubs leaderboard …` |
| `/leaderboard clubs|players|trophies|progression` | `/clubs rankings clubs|players|trophies|progression` |
| `/events active|upcoming` | `/clubs events active|upcoming` |
| `/club-log tag:… period:…` | `/clubs log tag:… period:…` |
| `/club-history tag:…` | `/clubs history tag:…` |
| `/club-compare first:… second:…` | `/clubs compare first:… second:… [view:summary|history|chart|image]` |
| `/view add|remove|list` | `/clubs view add|remove|list` |
| `/club-overview menu` | `/clubs fields` |
| `/clublogs add|remove|list` | `/clubs clublogs add|remove|list` with optional `period:` on `add`/`remove` (new: `/clubs clublogs preview`) |
| `/register-club tag:…` | `/clubs register tag:…` |
| `/remove-club club:…` | `/clubs remove club:…` |

### Player commands

| Before | Use instead |
| --- | --- |
| `/me [tag:…]` | `/me profile [tag:…]` |
| — | `/me image [tag:…] [mode:…]` posts a public player image card (profile/brawler/rank/trophies/highest/season/history/win_rate/match_card/last_matches) |
| `/brawlers [tag:…] [sort:…] [filter:…]` | `/me brawlers list [tag:…] [sort:…] [filter:…]` |
| `/brawler name:… [tag:…]` | `/me brawlers detail name:… [tag:…]` |
| `/player-history tag:…` | `/player history tag:…` |
| `/player-battles tag:…` | `/player battles tag:…` |
| `/player-clubs tag:…` | `/player clubs tag:…` |
| `/player-compare first:… second:…` | `/player compare first:… second:…` |
| — | `/player ranked-history tag:…`, `/player trophy-seasons tag:…`, `/player push-stats tag:…`, `/player best-performance tag:…` |

### Member, verification and identity commands

| Before | Use instead |
| --- | --- |
| `/members tag:…` | `/members roster tag:…` |
| `/account list` | `/verify accounts list` |
| `/account set-main tag:…` | `/verify accounts set-main tag:…` |
| `/account verify start|check|cancel|status` | `/verify tag tag:…` / `/verify check` / `/verify cancel` / `/verify status` |
| `/verify info|settings|list` | `/verify info` / `/verify settings` / `/verify list` |
| `/tag-set user:… tag:…` | `/verify links set user:… tag:…` |
| `/verify find user|tag …` | `/verify find user|tag …` |
| `/unverify-one user|tag …` | `/verify unverify-one user|tag …` |
| `/unverify-all user:…` | `/verify unverify-all user:…` |
| `/delete-me` | `/verify delete-me` |
| `/settings set-verified-role role:…` | `/verify set-verified-role role:…` |
| `/settings clear-verified-role` | `/verify clear-verified-role` |
| `/member-history tag:…` | `/members history tag:…` |
| `/member-search player query:…` | `/members find player query:…` |
| `/member-search discord user:…` | `/members find discord user:…` |

### Roles, automation and administration

| Before | Use instead |
| --- | --- |
| `/fn list|set|me|nickname|rules …` | `/fn list|set|me|nickname|rules …` |
| `/club-roles view|setup|set|clear|refresh|me` | `/fn club-roles view|setup|set|clear|refresh|me` |
| `/sync run|status` | `/settings sync run|status` |
| `/inactivity view|set|clear-channel|disable` | `/settings inactivity view|set|clear-channel|disable` |
| `/audit` | `/settings audit view` |
| `/auto setup` | `/settings automation setup` |
| `/update` | `/settings refresh-roles` |
| `/settings view|setup|…` | `/settings view|setup|…` |

### Information commands

| Before | Use instead |
| --- | --- |
| `/help` | `/help directory` |
| `/info about|status` | `/help about|status` |
| `/ping` | `/help ping` |
| `/staff overview|list` | `/help staff overview|list` |

## Automation added with this build

- `/clubs clublogs preview club:<club-uuid> [period:today|week|season]` requires `clubs:write` and only accepts a log configured for the current guild. It acknowledges privately, then posts the combined full-page PNG publicly in that channel without components.
- Scheduled club-log posts use the existing configured log channels. Stored history is included, so a newly added Members & Roles log backfills past changes once. Change events are marked delivered under the legacy `today` key after their PNG posts successfully, so failures stay queued for retry without republishing old ledger rows.
- Trophy digests are separate PNGs posted once per completed UTC window: Daily at 00:00, Weekly on Monday 00:00, Season at the first midnight after `BRAWL_SEASON_END_ISO`. Migration `0033_club_log_digest_posts.sql` adds the per-guild/per-log/per-period/per-window ledger that makes the 60-second digest poll restart-safe. Scheduled digests use stored official boundary snapshots first and render every stored roster member as a local PNG; only rows without a provable local delta are looked up in BrawlTools per-member history, and the post is credited with `Image by BrawlTools` only when that enrichment supplies a value. Rows whose boundary cannot be proven by either source show `—` instead of a fake zero.
- `/clubs clublogs preview`, Members & Roles event PNGs and the local digest fallback are built from stored official-API history only. The scheduled digest is the exception: BrawlTools JSON may gap-fill per-member deltas in the local digest renderer and is credited in the post content only when used.
- Operator notices reuse guild settings: sync uses the announcement channel with verification fallback; verification uses the verification channel with announcement fallback. All notices disable Discord mentions and are best-effort so they cannot fail a sync or verification.
- Report posts remain scheduled-only (`REPORTS_IMMEDIATE_ON_START=false`). Migrations `0032` (period-scoped deliveries) and `0033` (digest posts) must be applied before the split schedule is live.
