import { createLogger } from '@brawlhub/logging';
import { cleanTag } from '../../discord/format.js';
import {
  readBrawlToolsRefreshMarker,
  recordBrawlToolsRefreshMarker,
  type BrawlToolsRefreshMarker,
} from '../../state/store.js';

/**
 * Throttle for BrawlTools enrichment of the live trophy digest.
 *
 * The official sync keeps running every `SYNC_INTERVAL_MINUTES` (default 60)
 * and stored official snapshots stay authoritative, but the live digest is
 * re-rendered after every sync. Without a gate, any roster row with no provable
 * local delta would hit BrawlTools player history up to 96 times a day.
 *
 * State is persisted in `brawltools_refresh_markers`, so the cadence survives
 * restarts and applies across instances. A successful lookup starts the long
 * (default 4h) cooldown; a failed or rate-limited lookup starts only a short
 * (default 15m) retry cooldown. Completed daily, weekly and season digests are
 * not gated here: their claim flow already enriches each window once.
 */

/** Default minutes between successful BrawlTools lookups for one club. */
export const DEFAULT_BRAWLTOOLS_REFRESH_MINUTES = 240;
/** Default minutes before retrying a failed/rate-limited lookup for one club. */
export const DEFAULT_BRAWLTOOLS_RETRY_MINUTES = 15;
const MIN_MINUTES = 1;
const MAX_MINUTES = 1440;

const logger = createLogger('bot');
/** Local mirror used only when persistent state is unavailable. */
const fallbackMarkers = new Map<string, BrawlToolsRefreshMarker>();
let warnedAboutPersistence = false;

/** Read a cadence in minutes, defaulting when unset/invalid and clamping to 1..1440. */
function readMinutes(value: string | undefined, fallback: number): number {
  const parsed = value === undefined || value.trim() === '' ? Number.NaN : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, Math.floor(parsed)));
}

export function readBrawlToolsRefreshMinutes(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  return readMinutes(env.BRAWLTOOLS_REFRESH_MINUTES, DEFAULT_BRAWLTOOLS_REFRESH_MINUTES);
}

export function readBrawlToolsRetryMinutes(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  return readMinutes(env.BRAWLTOOLS_RETRY_MINUTES, DEFAULT_BRAWLTOOLS_RETRY_MINUTES);
}

function warnPersistence(error: unknown, context: string): void {
  if (warnedAboutPersistence) return;
  warnedAboutPersistence = true;
  logger.warn(context, {
    error: error instanceof Error ? error.message : String(error),
  });
}

async function loadMarker(clubTag: string): Promise<BrawlToolsRefreshMarker | null> {
  try {
    return await readBrawlToolsRefreshMarker(clubTag);
  } catch (error) {
    // Fail open: no persistent state must never stop the digest rendering.
    warnPersistence(error, 'BrawlTools refresh marker unavailable; using local state');
    return fallbackMarkers.get(clubTag) ?? null;
  }
}

export interface BrawlToolsRefreshOptions {
  readonly successIntervalMinutes?: number;
  readonly retryIntervalMinutes?: number;
}

/**
 * Check whether one club's live digest may attempt BrawlTools enrichment.
 *
 * Uses wall-clock time, not the digest window: this guards request budget and
 * must behave the same for live refreshes and any historical replay.
 */
export async function shouldRefreshBrawlToolsLive(
  tag: string,
  now: Date = new Date(),
  options: BrawlToolsRefreshOptions = {},
): Promise<boolean> {
  const key = cleanTag(tag);
  if (key === '') return true;

  const marker = await loadMarker(key);
  if (marker === null) return true;
  const nowMs = now.getTime();
  const successMs = (options.successIntervalMinutes ?? readBrawlToolsRefreshMinutes()) * 60_000;
  const retryMs = (options.retryIntervalMinutes ?? readBrawlToolsRetryMinutes()) * 60_000;

  if (
    marker.lastSuccessAt !== null &&
    nowMs >= marker.lastSuccessAt &&
    nowMs - marker.lastSuccessAt < successMs
  ) {
    return false;
  }
  if (nowMs >= marker.lastAttemptAt && nowMs - marker.lastAttemptAt < retryMs) {
    return false;
  }
  return true;
}

/** Record the outcome of one BrawlTools lookup for a club's live digest. */
export async function recordBrawlToolsLiveResult(
  tag: string,
  outcome: 'success' | 'failure',
  now: Date = new Date(),
): Promise<void> {
  const key = cleanTag(tag);
  if (key === '') return;
  const nowMs = now.getTime();
  const previous = fallbackMarkers.get(key) ?? null;
  fallbackMarkers.set(key, {
    clubTag: key,
    lastSuccessAt:
      outcome === 'success' ? nowMs : (previous?.lastSuccessAt ?? null),
    lastAttemptAt: nowMs,
  });
  try {
    await recordBrawlToolsRefreshMarker({ clubTag: key, outcome, now: nowMs });
  } catch (error) {
    warnPersistence(error, 'BrawlTools refresh marker write failed; using local state');
  }
}

/** Clear the local fallback mirror. Intended for tests. */
export function resetBrawlToolsLiveRefreshGate(): void {
  fallbackMarkers.clear();
  warnedAboutPersistence = false;
}
