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
