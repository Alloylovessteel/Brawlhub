# Architecture

This document describes the data and security design for BrawlHub. The repository covers root configuration, the `.env` template, the migration runner, the initial schema with RLS, the bot workspace, and the `shared`, `database` and `logging` packages. The sync engine and Discord commands build on that foundation. See the [delivery capabilities](#delivery-capabilities).

## Goals

- Support **11–20 clubs in one Discord server** from a single deployment.
- Use only the **official Brawl Stars API** as a data source.
- Keep every user's access **scoped to their own clubs**.
- Make synchronization **idempotent and restart-safe** (no duplicate rows or events).
- Store **no Discord OAuth tokens** in our database.

## Trust boundaries

There are two distinct callers of the database:

| Caller | Credential | Access model |
| --- | --- | --- |
| Discord bot and scheduled jobs | `SUPABASE_SERVICE_ROLE_KEY` | Server-side only; bypasses RLS for sync, verification and administration. |
| Migration runner and CLIs | `SUPABASE_SERVICE_ROLE_KEY` / `DATABASE_URL` | Bypass RLS; run from trusted operator machines or deployment steps. |

The service-role key, direct `DATABASE_URL`, `DISCORD_*` secrets and `BRAWL_STARS_API_KEY` must remain server-side. No secret is exposed to Discord users; bot responses contain rendered data only.

## User-scoped Supabase access: RLS vs service role

- **RLS is enabled on every table.** Public tables have an explicit `SELECT ... USING (true)` policy; private tables have policies keyed on `auth.uid()` resolved through club-scoped roles.
- **Authorization uses `user_roles`.** Rows carry `scope` (`global` or `club`), `club_id`, and `role` (`owner`, `admin`, `staff`, `member`). Policies call `SECURITY DEFINER` helpers — `is_global_staff(auth.uid())` and `has_club_access(auth.uid(), club_id)` — which read roles on the caller's behalf.
- **Read-only for clients.** There are no `INSERT`/`UPDATE`/`DELETE` policies for `anon` or `authenticated` anywhere. All writes are performed by the trusted service role, which bypasses RLS.
- **Service-role access is narrowly held.** The service-role key is used only by trusted jobs: applying migrations, running sync and maintaining derived data. It is loaded from server-only environment variables and never committed.
- **Bot authorization is separate.** Discord commands resolve the actor's guild-scoped roles through the trusted client before any database action; RLS is a defence-in-depth layer for any future user-scoped client.

## Public vs private tables

| Classification | Tables | Access |
| --- | --- | --- |
| Public | `clubs`, `players` | Anonymous and authenticated `SELECT` via RLS policy. |
| Private, user-scoped | `profiles` (own row / global staff), `club_private`, `club_memberships`, `guild_settings`, `staff_members`, `blacklists`, `audit_logs` | Authenticated `SELECT` subject to RLS policies using the helpers above. |
| Service-role only | `sync_runs`, `membership_events`, `club_snapshots`, `player_snapshots`, `notifications`, `user_roles`, `discord_users` | No client policies or grants; trusted jobs only. |

Nothing is public by accident: a table becomes readable only through a deliberate policy and grant. Future changes may add narrowly scoped `SELECT` policies for some service-role-only tables (for example club-scoped membership events), but never for tokens or unrestricted history.

## Temporal `club_memberships` (transfers)

Membership is modeled as a validity interval, not a mutable current-club column, so history is preserved and transfers are representable:

- Columns: `club_id`, `player_id`, `role`, `valid_from`, `valid_to` (nullable — `NULL` means "still current").
- A **transfer** closes the old row (`valid_to = t`) and opens a new row for the destination club (`valid_from = t`). Both rows remain for history.
- A unique index on `(player_id)` where `valid_to IS NULL` guarantees at most one open membership per player; transfer logic must close the old row first.
- "Who was in club X at time T" is a range predicate: `valid_from <= T AND (valid_to IS NULL OR valid_to > T)`.

## `membership_events`

An append-only, service-role-only event log that records how rosters changed:

- Columns: `player_id`, `from_club_id` (nullable), `to_club_id` (nullable), `event_type`, `source_sync_run_id`, `detected_at`.
- Event types: `join` (`to_club_id` set), `leave` (`from_club_id` set), and `transfer` (both set).
- Events are derived by diffing the current API snapshot against the previous membership state.
- **Idempotency:** `UNIQUE NULLS NOT DISTINCT (player_id, event_type, from_club_id, to_club_id, source_sync_run_id)` makes replaying a sync a no-op via `ON CONFLICT DO NOTHING`.

## `sync_runs`

One row per sync attempt, used for auditing and concurrency control:

- Columns: `scope`, `period_start`, `status` (`running` / `completed` / `failed`), `started_at`, `finished_at`, `error`, `records_processed`.
- **Multiple attempts per `(scope, period_start)`:** forced sync inserts a new run row instead of rewriting the last completed one. A failed forced attempt therefore cannot invalidate snapshots published by the previous completed run. Normal failed/stale retries still reuse their own run id so membership-event idempotency is preserved (migration `0055`).
- **Advisory lock (sync runner design):** each sync acquires a Postgres transaction-scoped advisory lock keyed by `(scope, period_start)` before doing work, then re-checks the latest run row inside the lock. This serializes concurrent workers and makes restarts safe. The lock is applied by the sync runner, not by the initial schema.
- Reported counts come from rows actually written during the run; no numbers are invented.

## Idempotency constraints across snapshots, events, and notifications

All sync-derived writes are upserts with conflict handling so repeated runs converge:

- **Snapshots:** `club_snapshots` is unique on `(club_id, sync_run_id)` and `player_snapshots` on `(player_id, sync_run_id)` — one raw snapshot per entity per run. The raw API response is retained in `raw` with a `payload_hash` for auditability.
- **Events:** the `NULLS NOT DISTINCT` unique key described above prevents duplicate membership events.
- **Notifications:** unique on `(event_id, channel_id, kind)` — one message per logical event per Discord channel/kind.
- Summaries and events are derived from snapshots, never fabricated.

## Brawl Stars API client

- Base URL comes from `BRAWL_STARS_BASE_URL`.
- Every request sends `Authorization: Bearer ${BRAWL_STARS_API_KEY}`.
- There is **no token endpoint and no token cache**: the developer API key is a static credential sent directly on each request.
- The client is server-side only (`packages/brawl-stars`); it never runs in the browser. It handles throttling, retry/backoff and response validation, and is the single entry point for official API data.
- Official static endpoints are preferred: `GET /brawlers` supplies authoritative brawler IDs/names and `GET /events/rotation` supplies the live map/mode rotation.

## Static metadata (BrawlAPI)

- `packages/brawlapi` is a cached, server-side-only client for `https://api.brawlapi.com`.
- BrawlAPI is used only for metadata the official API does not expose: profile icon, club badge, brawler portrait, map and game-mode asset URLs.
- Names, trophies, rosters, rankings, battle history and live events always come from the official Brawl Stars API or stored official API snapshots. BrawlAPI failures degrade to Unicode/URL fallbacks and never fail a Discord command.
- BrawlAPI `/v1/events` is not used: it is a static catalogue and cannot replace the official live `GET /events/rotation` endpoint.

## No stored Discord tokens

- BrawlHub does not operate a Discord OAuth login flow. `discord_users` is a directory cache for linked profiles only.
- `DISCORD_TOKEN` is the bot account's own credential (not an OAuth token) and is read server-side only.
- No Discord access or refresh tokens are stored in the application schema.

## Data flow

1. A member verifies ownership of a player tag through the in-game icon challenge; the bot writes the `profiles` and `discord_users` link with the trusted client.
2. The bot resolves the actor's guild-scoped roles from `user_roles` before running commands.
3. A trusted sync job takes the advisory lock, records a `sync_run`, calls the Brawl Stars API with the Bearer key, writes snapshots, derives temporal memberships and `membership_events`, and emits idempotent notifications.
4. No Discord OAuth tokens are persisted by the app.

## Delivery capabilities

| Capability | Scope | Status |
| --- | --- | --- |
| Verified identity and configuration | Main/alt accounts, Discord identity links, admin authorization and guild-scoped settings | Available |
| Sync and club operations | Official API sync, registered guild clubs, club commands, overview toggles, club logs and scheduled reports | Available |
| Player and history views | Player profiles, trophy/membership history, official battle-log history, scoped history RLS | Available |
| Ranked roles and automation | Ranked-role commands (`/fn`), `/settings automation setup`, and full `/settings refresh-roles` refresh | Available |
| Bot presentation | Static player icons, club badges and brawler portraits | Available |

Every capability keeps reads and writes inside the invoking Discord guild. Player and club statistics, rosters and battle logs come only from the official Brawl Stars API or stored official snapshots; BrawlAPI supplies static metadata and assets only. As an explicit operator-approved exception, scheduled trophy digests prefer stored official boundary snapshots and use BrawlTools per-member history only for rows without a provable local delta; scheduled output is text embeds with no image credit, and failures fall back to the stored official view. Stored snapshot collection and all other club-log renderers remain official/local only.
