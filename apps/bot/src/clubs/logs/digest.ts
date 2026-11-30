/** UTC boundaries for scheduled trophy-progression digests. Pure logic, no I/O. */

import type { ClubLogPeriod } from '../types';

export interface ClubLogDigestBoundary {
  readonly period: ClubLogPeriod;
  /** Stable idempotency key for one window or live current-day view. */
  readonly periodKey: string;
  /** First instant of the window (used as the season baseline). */
  readonly windowStart: Date;
  /** Rendering clock: completed-window end, or the current instant for a live view. */
  readonly windowEnd: Date;
  /** Short human-readable label for the message header. */
  readonly label: string;
}

export interface ClubLogDigestConfig {
  readonly seasonStartIso?: string | undefined;
  readonly seasonEndIso?: string | undefined;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function parseIso(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function utcMidnight(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function shiftDays(date: Date, days: number): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + days),
  );
}

/** Monday 00:00 UTC for the week containing the supplied instant. */
function startOfWeek(date: Date): Date {
  const midnight = utcMidnight(date);
  const mondayOffset = (midnight.getUTCDay() + 6) % 7;
  return shiftDays(midnight, -mondayOffset);
}

function dateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function formatDay(date: Date): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

function formatRange(start: Date, end: Date): string {
  const last = formatDay(end);
  if (dateKey(start) === dateKey(end)) return `${last}, ${end.getUTCFullYear()}`;
  return `${formatDay(start)} – ${last}, ${end.getUTCFullYear()}`;
}

/**
 * Current UTC-day boundary for a live club-log refresh. Unlike a scheduled
 * digest, this represents the day that is still in progress: `windowEnd` is
 * the supplied instant and the label is the current UTC date.
 */
export function currentClubLogDigestBoundary(now: Date): ClubLogDigestBoundary {
  const windowStart = utcMidnight(now);
  return {
    period: 'today',
    periodKey: dateKey(windowStart),
    windowStart,
    windowEnd: now,
    label: formatDay(windowStart),
  };
}

/**
 * Next UTC instant at which a sync should run to capture a real digest boundary.
 *
 * Daily, weekly and season windows all end at UTC boundaries, so a sync shortly
 * before the next boundary gives snapshots a defensible baseline and ending.
 * Season start boundaries are included because they are the season baseline.
 * The returned instant may be slightly in the past when the caller is already
 * inside the lead window; schedulers should clamp the delay once and then move
 * past that boundary.
 */
export function nextClubLogBoundarySyncAt(
  now: Date,
  config: ClubLogDigestConfig,
  leadMs: number,
): Date {
  const nowMs = now.getTime();
  const lead = Number.isFinite(leadMs) && leadMs > 0 ? leadMs : 0;
  const candidates: number[] = [utcMidnight(now).getTime() + DAY_MS];

  const seasonStart = parseIso(config.seasonStartIso);
  const configuredSeasonEnd = parseIso(config.seasonEndIso);
  if (seasonStart !== null && configuredSeasonEnd !== null && configuredSeasonEnd > seasonStart) {
    const seasonLength = configuredSeasonEnd - seasonStart;
    let cycleStart = seasonStart;
    // The configured window may be years old; jump close before iterating.
    if (nowMs >= cycleStart) {
      cycleStart += Math.floor((nowMs - cycleStart) / seasonLength) * seasonLength;
    }
    for (let index = 0; index < 4; index += 1) {
      const start = cycleStart + index * seasonLength;
      const end = start + seasonLength;
      if (start > nowMs) candidates.push(start);
      if (end > nowMs) candidates.push(end);
    }
  }

  const eligible = candidates
    .filter((candidate) => candidate > nowMs && Number.isFinite(candidate))
    .map((candidate) => candidate - lead)
    .sort((left, right) => left - right);
  const next = eligible[0];
  return next === undefined ? new Date(nowMs + DAY_MS) : new Date(next);
}

/**
 * Digests due at this instant. Daily is always due (for the day that just
 * ended); the most recent completed week is checked on every poll so a missed
 * Monday can be recovered; season is due only at the first UTC midnight on or
 * after the configured season reset. Because the delivery ledger is keyed by
 * period/window, rechecking on every poll is safe.
 */
export function dueClubLogDigests(now: Date, config: ClubLogDigestConfig): ClubLogDigestBoundary[] {
  const midnight = utcMidnight(now);
  const windowEnd = new Date(midnight.getTime() - 1);
  const completedDay = shiftDays(midnight, -1);
  const boundaries: ClubLogDigestBoundary[] = [
    {
      period: 'today',
      periodKey: dateKey(completedDay),
      windowStart: completedDay,
      windowEnd,
      label: formatDay(completedDay),
    },
  ];

  const currentWeekStart = startOfWeek(midnight);
  const completedWeekStart = shiftDays(currentWeekStart, -7);
  const completedWeekEnd = new Date(currentWeekStart.getTime() - 1);
  boundaries.push({
    period: 'week',
    periodKey: dateKey(completedWeekStart),
    windowStart: completedWeekStart,
    windowEnd: completedWeekEnd,
    label: formatRange(completedWeekStart, completedWeekEnd),
  });

  const seasonStart = parseIso(config.seasonStartIso);
  const configuredSeasonEnd = parseIso(config.seasonEndIso);
  if (
    seasonStart !== null &&
    configuredSeasonEnd !== null &&
    configuredSeasonEnd > seasonStart
  ) {
    const seasonLength = configuredSeasonEnd - seasonStart;
    let seasonEndMs = configuredSeasonEnd;
    while (seasonEndMs + seasonLength <= now.getTime()) seasonEndMs += seasonLength;

    if (seasonEndMs <= now.getTime()) {
      const seasonEnd = new Date(seasonEndMs);
      const midnightOfEnd = utcMidnight(seasonEnd);
      const firstPostMidnight =
        midnightOfEnd.getTime() >= seasonEndMs ? midnightOfEnd : shiftDays(midnightOfEnd, 1);
      if (midnight.getTime() >= firstPostMidnight.getTime()) {
        boundaries.push({
          period: 'season',
          periodKey: dateKey(seasonEnd),
          windowStart: new Date(seasonEndMs - seasonLength),
          windowEnd: new Date(seasonEndMs - 1),
          label: formatRange(new Date(seasonEndMs - seasonLength), new Date(seasonEndMs - 1)),
        });
      }
    }
  }

  return boundaries;
}
