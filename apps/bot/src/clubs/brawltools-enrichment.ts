import {
  createBrawlToolsClient,
  type BrawlToolsClient,
  type BrawlToolsClubHistoryPoint,
  type BrawlToolsClubLogEntry,
  type BrawlToolsChartRange,
} from '../brawltools/client.js';
import { escapeMarkdown } from '../discord/format.js';
import type { ClubLogPeriod, HistoryPeriod } from './types.js';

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

type ClubTools = Pick<
  BrawlToolsClient,
  'fetchClubHistory' | 'fetchClubLog' | 'fetchClubChart' | 'fetchClubImage'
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
