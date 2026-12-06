# Setup

> **Foundation note:** the foundation is in place — migration runner, initial RLS schema, web skeleton with a health endpoint, bot skeleton with a `ping` command, and the `shared` / `database` / `logging` packages. The dashboard, Brawl Stars client, sync engine, and Discord auth commands build on that foundation.

## Prerequisites

- Node.js **>= 20.11** and npm (`node --version`, `npm --version`)
- A Supabase project
- A Discord application with a bot
- A Brawl Stars developer API key (<https://developer.brawlstars.com/>)

## Environment variables

Copy the template and fill in real values — never commit `.env`:

```sh
# Windows (PowerShell)
Copy-Item .env.example .env

# macOS/Linux
cp .env.example .env
```

Variables (from `.env.example`):

| Group | Variable | Purpose |
| --- | --- | --- |
| App | `NODE_ENV` | `development` locally, `production` in deployment. |
| App | `NEXT_PUBLIC_APP_URL` | Public app URL (the only variable group exposed to the browser). |
| App | `LOG_LEVEL` | Logging level (e.g. `info`). |
| Supabase | `SUPABASE_URL` | Project URL. |
| Supabase | `SUPABASE_ANON_KEY` | Browser key; subject to RLS. |
| Supabase | `SUPABASE_SERVICE_ROLE_KEY` | Server-only key; bypasses RLS, trusted jobs only. |
| Supabase | `DATABASE_URL` | Direct Postgres connection used by `npm run db:migrate`. |
| Brawl Stars | `BRAWL_STARS_API_KEY` | Official developer key, sent as `Authorization: Bearer <key>`; no token endpoint or caching. This remains the top-priority source for verification, sync and stats. |
| BrawlTools | `BRAWLTOOLS_API_KEY` | Optional, separate key sent only as `X-API-Key`; never combine it with `BRAWL_STARS_API_KEY` or log it. |
| BrawlTools | `BRAWLTOOLS_BASE_URL` | Optional API base URL override (default `https://api.brawltools.net`). |
| BrawlTools | `BRAWLTOOLS_CDN_BASE_URL` | Optional secondary static-asset CDN base URL (default `https://cdn.brawltools.net`). |
| BrawlTools | `BRAWLTOOLS_TIMEOUT_MS` | Optional per-request timeout in ms (default `8000`, clamped to `1`–`60000`). |
| BrawlTools | `BRAWLTOOLS_IMAGE_CACHE_TTL_MS` | Optional in-process cache TTL for successful images in ms (default `120000`, clamped to `0`–`600000`; `0` disables). |
| BrawlTools | `BRAWLTOOLS_REFRESH_MINUTES` | Minimum minutes between **successful** BrawlTools lookups for one club's live trophy digest (default `240`, clamped to `1`–`1440`). Official sync and stored snapshots keep running every `SYNC_INTERVAL_MINUTES`; this only throttles optional gap-fill for rows the local history cannot prove. Persisted in `brawltools_refresh_markers` (migration `0068`). Completed daily/weekly/season digests still enrich once per window. |
| BrawlTools | `BRAWLTOOLS_RETRY_MINUTES` | Minimum minutes before retrying a failed or rate-limited live-digest lookup (default `15`, clamped to `1`–`1440`). A transient failure no longer costs the full 4h success cooldown. |
| Brawl Stars | `BRAWL_STARS_BASE_URL` | API base URL (default `https://api.brawlstars.com/v1`). |
| Brawl Stars | `SYNC_INTERVAL_MINUTES` | Sync cadence in minutes (default `60`, clamped to `1`–`1440`). An additional boundary sync runs one minute before each UTC daily, season-start and season-end boundary so trophy digests have real official baselines and endings. |
| Brawl Stars | `BRAWL_STARS_MIN_INTERVAL_MS` | Minimum delay between Brawl Stars API requests in ms (default `150`). |
| Brawl Stars | `BATTLE_RAW_RETENTION_DAYS` | Days to keep full official battle JSON before trimming it to `{}` (default `3`). Results, mode, map and trophy change are kept; this only reclaims the large payload. |
| Brawl Stars | `BATTLE_ROW_RETENTION_DAYS` | Days to keep battle rows before deleting them (default `60`). Player battle history and charts expose at most 60 days; club history and leaderboards still use their own 90-day windows. |
| Discord | `VERIFICATION_AUTO_CHECK_INTERVAL_SECONDS` | Automatic icon-verification poll cadence in seconds (default `60`, clamped to `15`–`3600`). Active challenges are checked via the official API and verified without waiting for `/verify check`. |
| Discord | `VERIFICATION_AUTO_CHECK_BATCH_SIZE` | Maximum active challenges checked per auto-verification poll (default `50`, clamped to `1`–`500`) to clear large rosters within the 30-minute icon TTL while rate-limiting official API calls. |
| Sync | `SYNC_SECRET` | Server-only bearer secret for `/api/sync`; blank makes the endpoint return `503`. |
| Discord | `OVERVIEW_INTERVAL_MINUTES` | Club stats overview refresh cadence (default `30`, clamped to `1`–`1440`). The channel is set per guild with `/settings set-overview-channel`. |
| Discord | `CLUB_LOGS_INTERVAL_MINUTES` | Members & Roles event-log poll cadence (default `5`, clamped to `1`–`1440`). Trophy digests are polled separately every 60s and posted once per completed window. Channels and periods are set per guild with `/clubs clublogs add`. |
| Discord | `CLUB_LOGS_PERIOD` | Legacy global period setting; unused. Choose periods per subscription with `/clubs clublogs add ... period:...`. |
| Brawl Stars | `BRAWL_SEASON_START_ISO` | Real UTC season start used for Season trophy progression (e.g. `2026-11-05T08:00:00.000Z`). Omit to hide Season data. All progression windows require a stored baseline snapshot within two hours of their boundary; older baselines are shown as unknown. |
| Brawl Stars | `BRAWL_SEASON_END_ISO` | Real UTC season reset used only to time the completed-season trophy digest (e.g. `2026-12-03T08:00:00.000Z`). Later seasons are inferred from the interval. |
| Discord | `DISCORD_TOKEN` | Bot token (server-side only). |
| Discord | `DISCORD_CLIENT_ID` | Discord application ID. |
| Discord | `DISCORD_CLIENT_SECRET` | Discord OAuth client secret (server-side only). |
| Discord | `DISCORD_GUILD_ID` | Target Discord server (guild) ID. |
| Discord | `DISCORD_CALLBACK_URL` | OAuth callback, `http://localhost:3000/api/auth/callback` locally. |
| Discord | `DISCORD_NOTIFICATION_CHANNEL_ID` | Optional channel for membership-change notifications; blank disables them. |

Only `NEXT_PUBLIC_*` is exposed to browsers. Keep every other value server-side.

### Optional BrawlTools enrichment

BrawlHub always loads players, clubs, verification and reports from the official Brawl Stars API or stored official snapshots first. BrawlTools is only layered on top:

- `/me profile` opens the BrawlTools-style Start, Brawlers, Activity, History, Season and Accounts pages. Start is a text-only Classic Player embed (not an attached PNG): official profile/brawler data and stored trophy progression are loaded first, and the free BrawlTools player summary fills only fields official data cannot prove (such as play time, records and mastery). Fields whose source does not expose a value are omitted; no cost or match-count formula is invented. BrawlTools is credited only when one of its values is actually displayed. `/me image` remains the image-based command. Trophies, battles and club history in the other embeds come from stored official sync data; ranked/trophy-season history is queried only when a BrawlTools key is configured and is credited only when values were actually used. The navigation is bound to the invoking Discord user and guild, and every click rechecks verification. Custom emoji are used only when the current guild can supply the configured ID; otherwise Unicode fallbacks prevent raw `<:name:id>` markup. DMs keep a component-free reply.
- `/me image` posts an in-message dropdown so the invoking user can switch presets without retyping the command; the menu is bound to that Discord user and rechecks verification on every click. DMs keep the existing component-free reply.
- `/me image` presets try BrawlTools first: profile → Classic Player, brawler → Detailed Brawler, rank → Brawler Ranks, trophies → Brawler Trophy, highest → Highest Trophy, season → Season Progress, history/last_matches → Last Matches, win_rate → Current Win Rate, match_card → Match Card.
- `/me chart` and club chart/image styles try BrawlTools first, then fall back to locally rendered stored-data charts.
- `/player ranked-history`, `/player trophy-seasons`, `/player push-stats` and `/player best-performance` use BrawlTools JSON when available and otherwise use stored official data.
- `/clubs history`, `/clubs log` and `/clubs compare view:history|chart|image` add clearly labelled BrawlTools context without overwriting stored official values.
- `/clubs overview style:image|chart`, the club details Chart button, and `/clubs compare view:…` post an in-message dropdown to switch club visuals/views without retyping the command. The menu is bound to the invoking guild and user; DMs stay component-free.
- Scheduled club-log trophy digests (daily/weekly/season) are text embeds, keep the full roster and use stored official boundary snapshots first. BrawlTools per-member player history is looked up only for rows without a provable local delta; enriched values are shown in the embed with no image or BrawlTools credit. Rows whose boundary cannot be proven by either source show `—` rather than a fake zero. Snapshot collection and local JSON logic continue unchanged, so `/clubs clublogs preview` still posts a local full-page PNG and Members & Roles events are also scheduled as text embeds.
- Static assets fall back to `https://cdn.brawltools.net` only when BrawlAPI misses or returns its internal Brawlify fallback: player icons, club badges, brawler portraits, map art, star powers, gadgets, hypercharges and gears.
- A successful BrawlTools image is converted to PNG, briefly cached in process, and credited with `Image by BrawlTools`; JSON context is labelled as BrawlTools data. Switching `/me image` presets shows an immediate preparing status while the first fetch runs.
- Any failure — rate limit, daily quota, invalid response, network error — returns the existing stored/local data silently. BrawlTools is never a hard dependency.
- The free tier works without a key, but a separate `BRAWLTOOLS_API_KEY` raises the limits. Keep it in its own variable and never log it.

## Discord developer portal steps

1. Open <https://discord.com/developers/applications> and create an application.
2. Copy the **Application ID** into `DISCORD_CLIENT_ID`.
3. Under **OAuth2**, copy the **Client Secret** into `DISCORD_CLIENT_SECRET`.
4. Add the redirect URL to **OAuth2 → Redirects**: `http://localhost:3000/api/auth/callback` (matches `DISCORD_CALLBACK_URL`). Use your production callback URL when deploying.
5. Go to **Bot**, create/reset the bot token, and put it in `DISCORD_TOKEN`.
6. Enable the required privileged Gateway intents (e.g. Server Members) if the bot needs member data.
7. Enable Developer Mode in Discord, right-click your server, and copy its ID into `DISCORD_GUILD_ID`.
8. Invite the bot to that guild with the OAuth2 URL generator (bot scope and the permissions it needs).

## Supabase auth configuration

1. In the Supabase dashboard, open **Authentication → Providers** and enable **Discord**.
2. Paste the Discord **Client ID** and **Client Secret** from step 3/4 above.
3. Add `http://localhost:3000/api/auth/callback` to the allowed redirect URLs (also set your production URL when deploying).
4. Confirm `NEXT_PUBLIC_APP_URL` matches the origin users are browsing.
5. RLS policies are applied by `npm run db:migrate`; verify private tables are not readable anonymously and never expose the service-role key to the client.

## Install and migrate

```sh
npm install
npm run db:migrate
npm run db:status
```

`npm run db:migrate` runs `node scripts/migrate.mjs` against `DATABASE_URL`, applying `supabase/migrations`. `npm run db:status` runs `node scripts/migrate.mjs --status`. If `db:status` reports a `0051_report_delivery_bounds_and_pages` checksum mismatch, run the tracked `npm run db:repair-checksum` runner (`scripts/repair-migration-checksum.mjs`) described in [supabase/README.md](../supabase/README.md#0051-checksum-history--one-time-repair). It defaults to a dry run; after it verifies the recorded checksum and expected schema objects, `npm run db:repair-checksum -- --apply` updates only the single `0051` ledger row. Do not use `db:baseline` as a repair. SQL bundles under `supabase/sql/*.sql` are local/untracked and must be pasted into chat or the Supabase SQL editor manually.

## Running the apps

Everything together:

```sh
npm run dev
```

Web only:

```sh
npm run dev:web
```

Bot only:

```sh
npm run dev:bot
```

Dry-run check of the bot configuration. With no real `DISCORD_TOKEN` in `.env`, the bot logs the missing variable names and exits without connecting; with a valid token it logs in and registers commands:

```sh
npm run bot:start
```

Production build and start:

```sh
npm run build
npm start
```

### Identify the deployed build

Bake the commit into the image so `/help status` and the startup heartbeat can
show it:

```sh
docker compose build --build-arg BRAWLHUB_COMMIT=$(git rev-parse --short HEAD) bot
```

The value is validated and stored in `bot_build_heartbeats` on startup. To see
what is running without shell access to the container:

```sql
select application_version, build_commit, instance_id, started_at, recorded_at
  from public.bot_build_heartbeats
 where id = 'current';
```

If `build_commit` is null, the image was built without `BRAWLHUB_COMMIT`.

### Deploy a new build with Docker

BrawlHub is deployed as the bot only; the web service is not used. Run this from
the repository root on the Docker host. It pulls the code, bakes the commit into
the image, applies pending migrations with the new image, then recreates the
bot. `.env` is only re-read on recreate, so edit it first if a value changed.

```sh
cd /path/to/Brawlhub

git fetch origin
git checkout main
git pull --ff-only origin main

# .env is not reloaded by `restart`; this must happen before recreate.
grep -E '^(SYNC_INTERVAL_MINUTES|BATTLE_RAW_RETENTION_DAYS|BATTLE_ROW_RETENTION_DAYS)=' .env

# Bake the commit into the image so /help status and the heartbeat show it.
export BRAWLHUB_COMMIT=$(git rev-parse --short HEAD)

# Rebuild the bot image.
docker compose build bot

# Apply migrations using the freshly built image.
docker compose run --rm bot npm run db:migrate

# Recreate the bot so it uses the new image and re-reads .env.
docker compose up -d --force-recreate bot

# Optional: remove old dangling images from previous builds.
docker image prune -f

docker compose ps
docker compose logs --tail=50 bot
```

The web service is behind the optional `web` profile, so it is never built or
started by the commands above. If a web container is still running from an
earlier setup and is no longer needed, remove it with:

```sh
docker compose --profile web rm -sf web
```

Both services share the `brawlhub:local` image tag. If the web service is ever
used again, build both with the same `BRAWLHUB_COMMIT` (or rebuild the bot last)
so the heartbeat stays accurate.

### Image rendering fonts

The bot image installs DejaVu (Latin), Noto Core (non-CJK scripts and symbols),
Noto CJK (Chinese/Japanese/Korean), Symbola (older vector emoji) and a vendored
monochrome Noto Emoji font (`apps/bot/assets/fonts/`, SIL OFL 1.1) for newer
emoji. This makes player and club names render as real glyphs instead of
missing-glyph boxes, and adds roughly 140 MB to the image. The build fails if a
representative codepoint loses coverage.

Do not add `fonts-noto-color-emoji`: librsvg converts SVG text to paths and
drops bitmap/COLR color glyphs, so those characters would disappear from the
rendered PNGs.

After deploying, post `/clubs clublogs preview` for a club with non-Latin names
and confirm the PNG text is legible.

Quality checks:

```sh
npm run typecheck
npm test
npm run test:watch
```

## Register clubs and sync

Apply migrations first (`npm run db:migrate`), then register your real club tags and run a sync:

```sh
npm run clubs:register -- '#TAG1' '#TAG2'
npm run sync:run
```

Replace the `#TAG` placeholders with your actual Brawl Stars club tags. The register script reports `registered` and `rejected` counts and exits non-zero if any tag was rejected; it creates no placeholder clubs. `npm run sync:run` loads the root `.env`, prints the JSON result, and exits non-zero when the status is `failed`.

When a club command is used without `tag:`, the bot automatically uses the guild's only registered club. If the guild has several registered clubs, it shows an actor-bound chooser of that guild's clubs; selecting one continues the original command with its section, sort, filter and period preserved.

### Scheduled sync

The bot runs its first sync about 5 seconds after Discord login and then every `SYNC_INTERVAL_MINUTES` (default `60`, clamped to `1`–`1440`). It also schedules one extra sync one minute before each UTC daily, season-start and season-end boundary so official snapshots exist for daily, weekly and season digest baselines. A local guard skips a tick if the previous in-process run is still in progress, and a Postgres-backed `sync_locks` claim prevents the bot, web cron route and separate CLI processes from overlapping. Timers are cleared on shutdown. Notifications are posted to `DISCORD_NOTIFICATION_CHANNEL_ID` when configured; otherwise the notifier is a no-op so sync can clear its claim. No secrets are logged.

`sync_runs.error` describes the current run status. `sync_runs.last_error` preserves the most recent failure even after that run is retried successfully, so recovery remains auditable. To exercise a full repeated sync while keeping all idempotency protections, run with `SYNC_INTERVAL_MINUTES=1`, wait for the next minute boundary, and run it again.

### Club stats overview

For each guild with an overview channel configured via `/settings set-overview-channel`, the bot posts a fresh compact "Club Stats" message and **deletes the previous one** every `OVERVIEW_INTERVAL_MINUTES` (default `30`). The first post happens about 15 seconds after Discord login. Every active registered club appears on that one page: each club is one inline field, and clubs are split across additional embeds in the same message when there are more than 25 (up to Discord's 10-embed / 250-club limit). Clubs are sorted by trophies. The "Choose Clubs" menu is capped by Discord at 25 options and opens detailed `/clubs details` views for up to 10 selected clubs at once, ephemerally. All values come from stored official Brawl Stars API sync data; global/regional rank and true online status are explicitly caveated because the API does not expose them. Use `/settings clear-overview-channel` to stop posting. Timers are cleared on shutdown.

### Club logs and operator notices

For each guild with club logs configured via `/clubs clublogs add`, each subscription stores one or more trophy periods (`today`, `week`, `season`); repeat `/clubs clublogs add` with another `period:` choice to add more. Scheduled output is split into two streams in the configured channel:

- **Trophy progression digest** — a text embed containing only the period's ranked trophy deltas, posted once per **completed** window. Daily covers the previous UTC day and posts at 00:00 UTC; Weekly covers the previous Monday–Sunday and posts at Monday 00:00 UTC; Season covers the configured season and posts at the first UTC midnight after `BRAWL_SEASON_END_ISO`. The digest poll runs every 60 seconds, and `public.guild_club_log_digest_posts` records `(guild_id, log_id, period, period_key)` so restarts or overlapping polls never repost a window. Scheduled posts use stored official boundary snapshots first and show the full roster; BrawlTools per-member history is queried only for rows without a provable local delta, with no image or BrawlTools credit. Rows whose boundary cannot be proven by either source show `—` rather than a fake zero. When BrawlTools fails they fall back to the stored-snapshot view. Seasons after the configured one are inferred from the start-to-end interval. After a successful sync, the daily message may be edited in place as a live current-UTC-day view; the ledger advances to that day so the completed-day post is suppressed and no second daily message is created. Digests are scheduled auto-posts only.
- **Members & Roles log** — a separate text embed for joins, leaves, transfers, role/leadership changes and capacity, polled every `CLUB_LOGS_INTERVAL_MINUTES` (default `5`). Stored history is included so a newly added log backfills past changes once. Role events use a `ROLE UPDATED` badge and a sentence such as `Ranae (48,617 🏆) was demoted to Vice-President.`, with promotion/demotion derived from the official role hierarchy. Event IDs are marked delivered only after the embed posts successfully under the legacy `today` key, so failures stay queued for retry and old ledger rows are not republished. The embed's `Capacity` field shows the newest stored state (`30/30 full`, `28/30 open`, or `—`), not the number of capacity-transition rows.

Scheduled club-log embeds use official-API sync history stored by the bot; they are never live and never use BrawlAPI/Brawlify as a data source, except for the opt-in BrawlTools gap-fill described above. `/clubs clublogs remove club:<club-uuid> [period:...]` removes one period, or all subscriptions for that club when omitted. `/clubs clublogs preview club:<club-uuid> [period:...]` still posts the combined full-page PNG on demand: it requires `clubs:write`, only accepts a log configured for the current guild, acknowledges privately and posts the PNG publicly with no components.

Icon verification is automatic. After `/verify tag tag:YOURTAG`, the bot polls active challenges every `VERIFICATION_AUTO_CHECK_INTERVAL_SECONDS` (default `60`) and checks up to `VERIFICATION_AUTO_CHECK_BATCH_SIZE` challenges (default `50`) against the official Brawl Stars API per poll. An exact required-icon match completes the verification, sends a mention-safe DM to the member, posts the guild-scoped completion notice and reconciles configured roles. Mismatches stay pending until the 30-minute expiry; `/verify check` remains an immediate manual fallback, not a required step. Challenges are Supabase-backed, so a bot restart reuses live challenges until they expire.

### Verified-player nickname sync

For each guild with `guild_settings.nickname_sync_enabled = true` (the default after migration `0053`), BrawlHub automatically sets a verified member's **server nickname** from their linked Brawl Stars player name. The format is `<prefix> <player name>`, for example `[TAG] Alpha`; brackets are kept exactly as typed. Configure the server-wide default with `/fn nickname set prefix:[TAG]`, remove it with `/fn nickname clear`, and inspect the current setup with `/fn nickname view`. A registered club can override the default: `/fn nickname set prefix:[TAG] club:<registered club>` sets that club's prefix, `/fn nickname clear club:<registered club>` removes it, and both the `club` option and `/settings setup` → Automation & nicknames → Club nickname prefixes offer the registered-club picker. The prefix resolves from the verified main's **current club** (`club_memberships.valid_to IS NULL`), then the server default, then no prefix. `/fn nickname me` refreshes only your own nickname using the same resolved prefix, and `/fn nickname enable` / `disable` control the per-guild automatic job. The same job runs after verification, after completed syncs, after a club join/leave/switch, when a club prefix is set or cleared, and on the `AUTO_ROLE_INTERVAL_MINUTES` (default `15`) reconciliation schedule, so renamed players are picked up without a manual command.

Nicknames are limited to 32 characters: the prefix is capped at 16, then the player name is truncated to fit. Only guild-scoped verified main accounts are used; BrawlHub never infers ownership from Discord names or player tags. The bot needs `Manage Nicknames` and a role above the target member; permission, hierarchy, missing-member and owner cases are logged and skipped without failing verification or sync. Bot accounts and the guild owner are never renamed.

BrawlHub records every nickname it actually applies in the service-role-only `guild_managed_nicknames` ledger (migration `0056`). When a verified main is revoked, `/accounts set-main`, a staff link or unverify changes eligibility, or the guild disables sync with `/fn nickname disable`, BrawlHub checks the ledger and restores the member's **original previous nickname** only if the current nickname still equals the one BrawlHub applied. A previous nickname of "none" is cleared with `setNickname(null)`. If the member changed the nickname manually, that change is left alone and the ledger row is released. A confirmed missing member (Discord `10007`/404/`unknown member`) releases the ledger without a Discord write; transient Discord errors leave the ledger active for the next retry and are counted as failures. The original previous nickname is preserved across unchanged sightings and reapplication, so a prefix change never overwrites it.

Rollout: apply `0056_guild_managed_nicknames.sql` and `0069_guild_club_nickname_prefixes.sql` with `npm run db:migrate` before deploying the bot build that writes the ledger and per-club prefixes. Sync remains opt-out (`nickname_sync_enabled NOT NULL DEFAULT true`); no slash-command anchors were added and nickname configuration stays under `/fn nickname ...` and `/settings setup`. Per-club prefixes live in `guild_club_nickname_prefixes` keyed `(guild_id, club_id)` and reference registered `clubs`, so only clubs tracked by the server can be configured. Existing nicknames have no ledger row, so BrawlHub will only begin restoring originals after the first nickname it applies post-migration.

Sync completion/failure and verification completion/failure send best-effort, mention-safe embeds to guild-configured channels. Operator notices use Unicode fallbacks (`✅ ❌ 🏷️ 👥 📝 ℹ️`) with `@name` text only — Discord pings are always disabled. Member-sync and verification failures use the line `ℹ️ Verification will be deleted after 30 minutes.`, matching the in-bot verification TTL. Sync notices use the announcement channel with verification fallback; verification notices use the verification channel with announcement fallback. A notice failure never changes the sync or verification result. Reports remain scheduled auto-posts; leave `REPORTS_IMMEDIATE_ON_START=false`. The report PNG capacity column is the current club state from the newest completed sync snapshot (`Open x/30`, `Full 30/30`, or `Unknown`), not a count of historical capacity transitions.

### Cron route

The web app exposes `POST /api/sync` (and `GET /api/sync`) with the same sync path. Set `SYNC_SECRET` and have your scheduler send it as a bearer token:

```sh
curl -X POST http://localhost:3000/api/sync \
  -H "Authorization: Bearer $SYNC_SECRET"
```

Responses are JSON with `Cache-Control: no-store`: `200` for `completed`/`skipped`, `401` for an invalid or missing token, `503` when `SYNC_SECRET` is unset, and `500` when the sync `failed`. Keep `SYNC_SECRET` server-side; it is never included in responses or logs.

## Health check

The web app exposes `GET /api/health`. With the web server running (`npm run dev:web`), check it with:

```sh
curl http://localhost:3000/api/health
```

The response is JSON containing `status` (`ok` when all checks pass, otherwise `degraded`), `timestamp`, and `checks` with booleans for `supabase` (a live query against `clubs` using the trusted client, when Supabase is configured), `brawlStarsKey`, and `discordConfig`. These are presence checks only — secret values are never read into the response. The endpoint always returns HTTP 200; inspect `status` rather than relying on the HTTP code.

## Deployment notes

- Set all non-`NEXT_PUBLIC_*` variables in the hosting environment (server/function secrets), not in client bundles. Use production values for `NEXT_PUBLIC_APP_URL`, `DISCORD_CALLBACK_URL`, and the Supabase redirect allow list.
- Run `npm run db:migrate` from a trusted deployment step with access to `DATABASE_URL`; keep the service-role key out of public build steps.
- Deploy the web app as a Next.js 16 app and run the bot as a separate long-lived process/worker (`npm run bot:start`). They scale independently.
- In CI, run `npm run typecheck`, `npm test`, and `npm run build` before deploying.
- Ensure RLS is enabled on private tables and that the service-role key is used only by trusted jobs.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `Node version` / engine warnings | Node older than 20.11 | Install Node >= 20.11 and re-run `npm install`. |
| `Cannot find type definition file for 'node'` (TS2688) or `tsx: not found` | Dependencies were installed with `NODE_ENV=production` or `--omit=dev`, so devDependencies were skipped | Run `npm ci` from the repository root; the committed `.npmrc` forces `include=dev`. Do not use `npm ci --omit=dev` for this project. |
| Migration fails to connect | Wrong `DATABASE_URL` | Check the direct Postgres connection string and network access; re-run `npm run db:migrate`. |
| `Checksum mismatch for 0051_report_delivery_bounds_and_pages` | Database recorded the temporarily edited `0051` from commit `9e26703` | Back up, run `npm run db:repair-checksum` (dry run), then `npm run db:repair-checksum -- --apply` after its schema checks pass. Then run `db:status` and `db:migrate`. See [supabase/README.md](../supabase/README.md#0051-checksum-history--one-time-repair). Never use `db:baseline`. |
| Supabase reads return empty or 401 | Wrong anon key, or RLS blocking rows | Verify `SUPABASE_URL`/`SUPABASE_ANON_KEY` and the user's club mapping/RLS policies. Do not "fix" by using the service-role key in the browser. |
| Discord login rejected / redirect mismatch | Callback URL not allowed | Add the exact `DISCORD_CALLBACK_URL` to Discord OAuth2 Redirects and Supabase allowed redirect URLs. |
| Bot fails to connect or times out | Bad `DISCORD_TOKEN` or missing intents | Reset the token in the developer portal, update `DISCORD_TOKEN`, and enable required privileged intents. |
| Brawl Stars API 401/403 | Invalid/missing key or wrong header | Confirm `BRAWL_STARS_API_KEY` is sent as `Authorization: Bearer <key>` from server code only. |
| Port 3000 already in use | Another local process | Stop that process or change the web port and update `NEXT_PUBLIC_APP_URL`/`DISCORD_CALLBACK_URL` to match. |
| Health check reports `degraded` | Supabase query failed, or `BRAWL_STARS_API_KEY` / `DISCORD_TOKEN` not configured | Check those env values and database connectivity; the endpoint reports presence only, never secrets. |
| Health check returns 404 | Web server not running on port 3000, or wrong path | Start `npm run dev:web` and request `/api/health`. |
