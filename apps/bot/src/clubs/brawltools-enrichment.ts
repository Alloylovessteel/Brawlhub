import {
  createBrawlToolsClient,
  type BrawlToolsClient,
  type BrawlToolsClubHistoryPoint,
  type BrawlToolsClubLogEntry,
  type BrawlToolsChartRange,
  type BrawlToolsPlayerHistoryPoint,
} from '../brawltools/client.js';
import { cleanTag, escapeMarkdown } from '../discord/format.js';
import type { ClubLogPeriod, ClubLogRow, ClubLogView, HistoryPeriod } from './types.js';

/**
 * Optional BrawlTools JSON enrichment for club commands.
 *
 * Club values shown by BrawlHub are always taken from stored official-API
 * snapshots first. These helpers add clearly labelled context on top and fail
 * open so rate limits, quota exhaustion or malformed responses never break a
 * club command.
 */

const BRAWLTOOLS_CREDIT = 'BrawlTools context · stored official BrawlHub snapshots remain authoritative';
/** BrawlTools chart option 1 is the club trophy chart. */
const BRAWLTOOLS_CLUB_TROPHY_CHART_OPTION = 1;
/** Player history is polled roughly every few hours; 200 points covers a week. */
const BRAWLTOOLS_PLAYER_HISTORY_LIMIT = 200;
/** Keep per-member enrichment well inside the free tier's request burst limit. */
const BRAWLTOOLS_MEMBER_CONCURRENCY = 3;
/** A BrawlTools point older than this cannot prove a precise window boundary. */
const BRAWLTOOLS_BOUNDARY_MAX_AGE_MS = 2 * 60 * 60 * 1000;

type ClubTools = Pick<
  BrawlToolsClient,
  | 'fetchClubHistory'
  | 'fetchClubLog'
  | 'fetchClubChart'
  | 'fetchClubImage'
  | 'fetchPlayerHistory'
>;

export interface ClubDigestWindow {
  readonly windowStart: Date;
  readonly windowEnd: Date;
}

export interface ClubEnrichmentOptions {
  /** Injected for isolated tests. */
  readonly tools?: ClubTools | undefined;
  readonly now?: Date | undefined;
  readonly seasonStartIso?: string | null | undefined;
}

function toolsFor(options: ClubEnrichmentOptions): ClubTools {
  return options.tools ?? createBrawlToolsClient();
}

function integer(value: number | null): string {
  return value === null ? '—' : new Intl.NumberFormat('en-US').format(value);
}

function day(timestamp: number): string {
  return new Date(timestamp * 1000).toISOString().slice(0, 10);
}

function cutoffForPeriod(
  period: HistoryPeriod | ClubLogPeriod,
  nowMs: number,
  seasonStartIso: string | null | undefined,
): number {
  if (period === 'all' || period === 'season') {
    const season = seasonStartIso === null || seasonStartIso === undefined ? null : Date.parse(seasonStartIso);
    return season !== null && Number.isFinite(season) ? season : nowMs - 90 * 86_400_000;
  }
  if (period === '7d') return nowMs - 7 * 86_400_000;
  if (period === '30d' || period === 'week') return nowMs - (period === 'week' ? 7 : 30) * 86_400_000;
  if (period === '60d') return nowMs - 60 * 86_400_000;
  if (period === '90d') return nowMs - 90 * 86_400_000;
  return startOfUtcDay(nowMs);
}

function startOfUtcDay(nowMs: number): number {
  const date = new Date(nowMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function filterByPeriod<T extends { readonly timestamp: number }>(
  entries: readonly T[],
  period: HistoryPeriod | ClubLogPeriod,
  nowMs: number,
  seasonStartIso: string | null | undefined,
): T[] {
  const cutoff = cutoffForPeriod(period, nowMs, seasonStartIso);
  const filtered = [...entries].filter((entry) => entry.timestamp * 1000 >= cutoff);
  return filtered.length > 0
    ? filtered
    : [...entries].sort((a, b) => b.timestamp - a.timestamp).slice(0, 3);
}

function historyLine(entry: BrawlToolsClubHistoryPoint): string {
  const details = [
    `${integer(entry.trophies)} trophies`,
    entry.members === null ? null : `${entry.members} members`,
    entry.threeVsThreeWins === null ? null : `${entry.threeVsThreeWins} 3v3 wins`,
    entry.soloWins === null ? null : `${entry.soloWins} solo wins`,
    entry.duoWins === null ? null : `${entry.duoWins} duo wins`,
  ].filter((part): part is string => part !== null);
  return `• ${day(entry.timestamp)} — ${details.join(' · ')}`;
}

/** Compact BrawlTools club-history context for `/clubs history` and comparisons. */
export async function loadClubHistoryContext(
  tag: string,
  period: HistoryPeriod,
  options: ClubEnrichmentOptions = {},
): Promise<string | null> {
  try {
    const entries = await toolsFor(options).fetchClubHistory(tag, 30);
    if (entries === null || entries.length === 0) return null;
    const recent = filterByPeriod(entries, period, options.now?.getTime() ?? Date.now(), options.seasonStartIso)
      .sort((left, right) => right.timestamp - left.timestamp)
      .slice(0, 4);
    if (recent.length === 0) return null;
    return `${BRAWLTOOLS_CREDIT}\n${recent.map(historyLine).join('\n')}`;
  } catch {
    return null;
  }
}

function logLine(entry: BrawlToolsClubLogEntry): string {
  const who = [entry.playerName, entry.playerTag === null ? null : `#${entry.playerTag}`]
    .filter((part): part is string => part !== null && part !== '')
    .map((part) => escapeMarkdown(part.replace(/@/g, '@\u200b')))
    .join(' ');
  const action = entry.joined === true ? 'joined' : entry.joined === false ? 'left' : entry.type;
  return `• ${day(entry.timestamp)} — ${who === '' ? 'member' : who} ${action}${entry.role === null ? '' : ` (${escapeMarkdown(entry.role)})`}`;
}

/** Compact BrawlTools club-log context for `/clubs log`. */
export async function loadClubLogContext(
  tag: string,
  period: ClubLogPeriod,
  options: ClubEnrichmentOptions = {},
): Promise<string | null> {
  try {
    const entries = await toolsFor(options).fetchClubLog(tag, 50);
    if (entries === null || entries.length === 0) return null;
    const recent = filterByPeriod(entries, period, options.now?.getTime() ?? Date.now(), options.seasonStartIso)
      .sort((left, right) => right.timestamp - left.timestamp)
      .slice(0, 4);
    if (recent.length === 0) return null;
    return `${BRAWLTOOLS_CREDIT}\n${recent.map(logLine).join('\n')}`;
  } catch {
    return null;
  }
}

/** Fetch a BrawlTools club image; returns null on every failure. */
export async function fetchBrawlToolsClubImage(
  tag: string,
  option: number,
  options: ClubEnrichmentOptions = {},
): Promise<Buffer | null> {
  try {
    return await toolsFor(options).fetchClubImage(tag, option);
  } catch {
    return null;
  }
}

/** Fetch a BrawlTools club chart; returns null on every failure. */
export async function fetchBrawlToolsClubChart(
  tag: string,
  option: number,
  options: ClubEnrichmentOptions = {},
  range?: BrawlToolsChartRange,
): Promise<Buffer | null> {
  try {
    return await toolsFor(options).fetchClubChart(
      tag,
      option,
      ...(range === undefined ? [] : [range]),
    );
  } catch {
    return null;
  }
}

function brawlToolsDate(value: Date): string | null {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) return null;
  const day = String(value.getUTCDate()).padStart(2, '0');
  const month = String(value.getUTCMonth() + 1).padStart(2, '0');
  const year = String(value.getUTCFullYear()).padStart(4, '0');
  return `${day}.${month}.${year}`;
}

/**
 * BrawlTools-generated PNG for a completed digest window.
 *
 * The public BrawlTools API exposes a bounded trophy chart rather than their
 * Discord-only Club Logs Premium renderer, so scheduled digests use that PNG
 * first and keep the local renderer as a fail-open fallback. Stored snapshots
 * and the local JSON path continue to be collected unchanged.
 */
export async function fetchBrawlToolsClubDigestImage(
  tag: string,
  window: ClubDigestWindow,
  options: ClubEnrichmentOptions = {},
): Promise<Buffer | null> {
  const from = brawlToolsDate(window.windowStart);
  const to = brawlToolsDate(window.windowEnd);
  if (from === null || to === null) return null;
  return await fetchBrawlToolsClubChart(
    tag,
    BRAWLTOOLS_CLUB_TROPHY_CHART_OPTION,
    options,
    { from, to },
  );
}

function playerDelta(
  history: readonly BrawlToolsPlayerHistoryPoint[],
  windowStartMs: number,
  windowEndMs: number,
): number | null {
  let baseline: number | null = null;
  let ending: number | null = null;
  for (const point of history) {
    const timestamp = point.timestamp * 1000;
    if (point.trophies === null) continue;
    // History is newest-first, so these are the closest points on each side.
    // A point too far from a boundary cannot prove that window's true value.
    if (
      timestamp <= windowStartMs &&
      baseline === null &&
      windowStartMs - timestamp <= BRAWLTOOLS_BOUNDARY_MAX_AGE_MS
    ) {
      baseline = point.trophies;
    }
    if (
      timestamp >= windowStartMs &&
      timestamp <= windowEndMs &&
      ending === null &&
      windowEndMs - timestamp <= BRAWLTOOLS_BOUNDARY_MAX_AGE_MS
    ) {
      ending = point.trophies;
    }
  }
  if (baseline === null || ending === null) return null;
  return ending - baseline;
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function rankRows(rows: readonly ClubLogRow[]): ClubLogRow[] {
  const sorted = [...rows].sort(
    (left, right) =>
      Number(left.unavailable === true) - Number(right.unavailable === true) ||
      right.change - left.change ||
      left.member.name.localeCompare(right.member.name) ||
      left.member.tag.localeCompare(right.member.tag),
  );
  let currentRank = 0;
  let previousChange: number | null = null;
  return sorted.map((row, index) => {
    if (previousChange === null || row.change !== previousChange) {
      currentRank = index + 1;
      previousChange = row.change;
    }
    return { ...row, rank: currentRank };
  });
}

/**
 * Fill unavailable per-member digest rows from BrawlTools player history.
 *
 * Stored official snapshots remain authoritative: rows with a proven local
 * delta are returned untouched and cause no BrawlTools traffic. Only members
 * without a local boundary observation are looked up. Every roster member is
 * retained; a row whose BrawlTools history cannot prove both window ends still
 * renders as `—` rather than a fabricated `+0`. A null result means BrawlTools
 * supplied no usable delta, so the caller can keep the unmodified local view.
 */
export async function loadBrawlToolsClubLogView(
  view: ClubLogView,
  window: ClubDigestWindow,
  options: ClubEnrichmentOptions = {},
): Promise<ClubLogView | null> {
  const startMs = window.windowStart.getTime();
  const endMs = window.windowEnd.getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  if (view.rows.length === 0) return null;

  const missingRows = view.rows.filter((row) => row.unavailable === true);
  if (missingRows.length === 0) return view;
  const tools = toolsFor(options);

  const uniqueTags = [...new Set(missingRows.map((row) => cleanTag(row.member.tag)))].filter(
    (tag) => tag !== '',
  );
  const histories = await mapBounded(uniqueTags, BRAWLTOOLS_MEMBER_CONCURRENCY, async (tag) => {
    try {
      return await tools.fetchPlayerHistory(tag, BRAWLTOOLS_PLAYER_HISTORY_LIMIT);
    } catch {
      return null;
    }
  });
  const historyByTag = new Map<string, readonly BrawlToolsPlayerHistoryPoint[] | null>();
  uniqueTags.forEach((tag, index) => historyByTag.set(tag, histories[index] ?? null));

  let filled = 0;
  const rows = view.rows.map((row) => {
    if (row.unavailable !== true) return row;
    const history = historyByTag.get(cleanTag(row.member.tag)) ?? null;
    const change = history === null ? null : playerDelta(history, startMs, endMs);
    if (change === null) return row;
    filled += 1;
    return { ...row, change, unavailable: false };
  });
  if (filled === 0) return null;

  return {
    ...view,
    rows: rankRows(rows),
    unavailable: rows.filter((row) => row.unavailable === true).length,
    enrichedFromBrawlTools: true,
  };
}
