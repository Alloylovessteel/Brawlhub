import { createLogger } from '@brawlhub/logging';
import {
  API_METRICS_RETENTION_DAYS,
  BATTLE_RAW_RETENTION_DAYS,
  BATTLE_ROW_RETENTION_DAYS,
  SNAPSHOT_RETENTION_DAYS,
  deleteExpiredInteractionState,
  deleteExpiredOfficialCache,
  deleteOldApiMetrics,
  deleteOldBattles,
  deleteOldSnapshots,
  trimOldBattleRaw,
} from './service';

const logger = createLogger('bot/retention');
const DAY_MS = 86_400_000;
const INITIAL_DELAY_MS = 60_000;
const REDACTED = '[REDACTED]';

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const token = process.env.DISCORD_TOKEN?.trim();
  return token !== undefined && token !== '' && message.includes(token)
    ? message.split(token).join(REDACTED)
    : message;
}

async function runRetentionStep(label: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error: unknown) {
    // Each table is independent: one failed statement must not skip the rest
    // of the daily cleanup (for example, a stale foreign key or a missing RPC).
    logger.warn('Retention step failed', { step: label, error: safeError(error) });
  }
}

async function runRetention(): Promise<void> {
  // Delete expired rows first so the raw trim only scans the retained window.
  await runRetentionStep('battles', async () => {
    const rows = await deleteOldBattles();
    if (rows.deleted > 0) {
      logger.info('Deleted expired battle rows', {
        deleted: rows.deleted,
        cutoff: rows.cutoff,
      });
    }
  });
  await runRetentionStep('battle-raw', async () => {
    const raw = await trimOldBattleRaw();
    if (raw.trimmed > 0) {
      logger.info('Trimmed old battle raw payloads', {
        trimmed: raw.trimmed,
        cutoff: raw.cutoff,
      });
    }
  });
  await runRetentionStep('snapshots', async () => {
    const snapshots = await deleteOldSnapshots();
    if (snapshots.clubSnapshots > 0 || snapshots.playerSnapshots > 0) {
      logger.info('Deleted expired snapshots', {
        clubSnapshots: snapshots.clubSnapshots,
        playerSnapshots: snapshots.playerSnapshots,
        cutoff: snapshots.cutoff,
      });
    }
  });
  await runRetentionStep('official-cache', async () => {
    const cache = await deleteExpiredOfficialCache();
    if (cache.deleted > 0) {
      logger.info('Deleted expired official API cache rows', { deleted: cache.deleted });
    }
  });
  await runRetentionStep('api-metrics', async () => {
    const metrics = await deleteOldApiMetrics();
    if (metrics.deleted > 0) {
      logger.info('Deleted old API call metrics', {
        deleted: metrics.deleted,
        cutoff: metrics.cutoff,
      });
    }
  });
  await runRetentionStep('interaction-state', async () => {
    const state = await deleteExpiredInteractionState();
    if (state.sessions + state.replays + state.challenges + state.leases > 0) {
      logger.info('Deleted expired interaction state', {
        sessions: state.sessions,
        replays: state.replays,
        challenges: state.challenges,
        leases: state.leases,
        cutoff: state.cutoff,
      });
    }
  });
}

/** Start the daily battle cleanup; returns a stop function. */
export function startBattleRawRetentionSchedule(): () => void {
  const tick = (): void => {
    void runRetention().catch((error: unknown) => {
      logger.warn('Battle retention failed', { error: safeError(error) });
    });
  };

  const intervalTimer = setInterval(tick, DAY_MS);
  const initialTimer = setTimeout(tick, INITIAL_DELAY_MS);
  logger.info('Battle retention enabled', {
    rawRetentionDays: BATTLE_RAW_RETENTION_DAYS,
    rowRetentionDays: BATTLE_ROW_RETENTION_DAYS,
    snapshotRetentionDays: SNAPSHOT_RETENTION_DAYS,
    apiMetricsRetentionDays: API_METRICS_RETENTION_DAYS,
    initialDelayMs: INITIAL_DELAY_MS,
    intervalMs: DAY_MS,
  });

  return () => {
    clearInterval(intervalTimer);
    clearTimeout(initialTimer);
  };
}
