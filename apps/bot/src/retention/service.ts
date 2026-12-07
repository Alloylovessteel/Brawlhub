import { createTrustedClient } from '@brawlhub/database';

function readPositiveDays(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** Full official battle payloads older than this are trimmed to `{}`. */
export const BATTLE_RAW_RETENTION_DAYS = readPositiveDays('BATTLE_RAW_RETENTION_DAYS', 3);

/**
 * Battle rows older than this are deleted outright. Lightweight rows (result,
 * mode, map, trophy change) are kept for the player-facing history window; the
 * raw payload is trimmed much sooner because it dominates database size.
 */
export const BATTLE_ROW_RETENTION_DAYS = readPositiveDays('BATTLE_ROW_RETENTION_DAYS', 60);

/**
 * Club/player snapshots older than this are deleted. Snapshots back history
 * charts and boundary comparisons; 90 days matches the club history window.
 */
export const SNAPSHOT_RETENTION_DAYS = readPositiveDays('SNAPSHOT_RETENTION_DAYS', 90);

/** API call metrics are diagnostic only; keep one month. */
export const API_METRICS_RETENTION_DAYS = readPositiveDays('API_METRICS_RETENTION_DAYS', 30);

const DAY_MS = 86_400_000;

/** Return the ISO cutoff used by the battle raw retention job. */
export function battleRawCutoff(now: Date, days: number = BATTLE_RAW_RETENTION_DAYS): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

/** Return the ISO cutoff used by the battle row deletion job. */
export function battleRowCutoff(now: Date, days: number = BATTLE_ROW_RETENTION_DAYS): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

export interface BattleRawRetentionResult {
  readonly trimmed: number;
  readonly cutoff: string;
}

export interface BattleRowRetentionResult {
  readonly deleted: number;
  readonly cutoff: string;
}

/** Return the ISO cutoff used by the snapshot deletion job. */
export function snapshotCutoff(now: Date, days: number = SNAPSHOT_RETENTION_DAYS): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

export interface SnapshotRetentionResult {
  readonly clubSnapshots: number;
  readonly playerSnapshots: number;
  readonly cutoff: string;
}

/**
 * Delete snapshot rows outside the retention window. Snapshots are only needed
 * for bounded history windows, so old rows are pure storage/egress cost.
 */
export async function deleteOldSnapshots(now: Date = new Date()): Promise<SnapshotRetentionResult> {
  const cutoff = snapshotCutoff(now);
  const db = createTrustedClient();
  const [club, player] = await Promise.all([
    db.from('club_snapshots').delete().lt('captured_at', cutoff).select('id'),
    db.from('player_snapshots').delete().lt('captured_at', cutoff).select('id'),
  ]);
  if (club.error) {
    throw new Error(`Club snapshot retention failed: ${club.error.message}`);
  }
  if (player.error) {
    throw new Error(`Player snapshot retention failed: ${player.error.message}`);
  }
  return {
    clubSnapshots: Array.isArray(club.data) ? club.data.length : 0,
    playerSnapshots: Array.isArray(player.data) ? player.data.length : 0,
    cutoff,
  };
}

/**
 * Replace old full battle JSON with an empty object. History rows, results and
 * derived fields are kept, so stats and battle history remain intact while the
 * large payloads are reclaimed.
 */
export async function trimOldBattleRaw(now: Date = new Date()): Promise<BattleRawRetentionResult> {
  const cutoff = battleRawCutoff(now);
  const db = createTrustedClient();
  const { data, error } = await db
    .from('player_battles')
    .update({ raw: {} })
    .lt('battle_time', cutoff)
    // postgrest-js stringifies filter values into the query string; a plain
    // object would become "[object Object]" and fail as jsonb input.
    .neq('raw', '{}')
    .select('id');
  if (error) {
    throw new Error(`Battle raw retention failed: ${error.message}`);
  }
  return { trimmed: Array.isArray(data) ? data.length : 0, cutoff };
}

/**
 * Delete battle rows outside the retention window. Call this before trimming
 * raw payloads so the smaller remaining set is the only one scanned.
 */
export async function deleteOldBattles(now: Date = new Date()): Promise<BattleRowRetentionResult> {
  const cutoff = battleRowCutoff(now);
  const db = createTrustedClient();
  const { data, error } = await db
    .from('player_battles')
    .delete()
    .lt('battle_time', cutoff)
    .select('id');
  if (error) {
    throw new Error(`Battle row retention failed: ${error.message}`);
  }
  return { deleted: Array.isArray(data) ? data.length : 0, cutoff };
}

/** Return the ISO cutoff used by the API metrics deletion job. */
export function apiMetricsCutoff(now: Date, days: number = API_METRICS_RETENTION_DAYS): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

export interface ApiCacheRetentionResult {
  readonly deleted: number;
}

export interface ApiMetricsRetentionResult {
  readonly deleted: number;
  readonly cutoff: string;
}

/**
 * Expired official API cache rows are never read again: `readOfficialCache`
 * treats them as a miss and the next write replaces the same key. Dropping them
 * reclaims the duplicated payloads without affecting live responses.
 */
export async function deleteExpiredOfficialCache(
  now: Date = new Date(),
): Promise<ApiCacheRetentionResult> {
  const db = createTrustedClient();
  const { data, error } = await db
    .from('official_api_cache')
    .delete()
    .lt('expires_at', now.toISOString())
    .select('provider');
  if (error) {
    throw new Error(`Official API cache retention failed: ${error.message}`);
  }
  return { deleted: Array.isArray(data) ? data.length : 0 };
}

/** API call metrics are diagnostic only; keep the recent window and drop the rest. */
export async function deleteOldApiMetrics(
  now: Date = new Date(),
): Promise<ApiMetricsRetentionResult> {
  const cutoff = apiMetricsCutoff(now);
  const db = createTrustedClient();
  const { data, error } = await db
    .from('api_call_metrics')
    .delete()
    .lt('requested_at', cutoff)
    .select('provider');
  if (error) {
    throw new Error(`API metrics retention failed: ${error.message}`);
  }
  return { deleted: Array.isArray(data) ? data.length : 0, cutoff };
}

/** Keep a day of slack so clock skew never deletes a still-usable row. */
export const EXPIRED_STATE_GRACE_MS = DAY_MS;

export interface ExpiredStateRetentionResult {
  readonly sessions: number;
  readonly replays: number;
  readonly challenges: number;
  readonly leases: number;
  readonly cutoff: string;
}

async function deleteBefore(
  table: string,
  column: string,
  cutoff: string,
  selectColumn: string,
): Promise<number> {
  const db = createTrustedClient();
  const { data, error } = await db.from(table).delete().lt(column, cutoff).select(selectColumn);
  if (error) {
    throw new Error(`${table} retention failed: ${error.message}`);
  }
  return Array.isArray(data) ? data.length : 0;
}

/**
 * Expired interaction sessions, replays, verification challenges and runtime
 * leases are invisible to readers but keep getting scanned. Delete them once
 * the grace window has passed.
 */
export async function deleteExpiredInteractionState(
  now: Date = new Date(),
): Promise<ExpiredStateRetentionResult> {
  const cutoff = new Date(now.getTime() - EXPIRED_STATE_GRACE_MS).toISOString();
  const [sessions, replays, challenges, leases] = await Promise.all([
    deleteBefore('guild_interaction_sessions', 'expires_at', cutoff, 'guild_id'),
    deleteBefore('guild_interaction_replays', 'expires_at', cutoff, 'guild_id'),
    deleteBefore('verification_challenges', 'expires_at', cutoff, 'guild_id'),
    deleteBefore('guild_runtime_leases', 'expires_at', cutoff, 'lease_kind'),
  ]);
  return { sessions, replays, challenges, leases, cutoff };
}
