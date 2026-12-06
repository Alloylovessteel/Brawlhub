import { createLogger } from '@brawlhub/logging';
import { normalizeBrawlTag } from '@brawlhub/shared';
import sharp from 'sharp';

/**
 * Optional BrawlTools enrichment client.
 *
 * The official Brawl Stars API remains the source of truth. This client is
 * deliberately fail-open: every failure returns `null` so the caller can keep
 * using existing official/local data. BrawlTools rate limits, missing keys and
 * quota exhaustion must never break a command.
 */

const logger = createLogger('bot');

const DEFAULT_BASE_URL = 'https://api.brawltools.net';
const DEFAULT_CDN_BASE_URL = 'https://cdn.brawltools.net';
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_TIMEOUT_MS = 60_000;
/** BrawlTools generally caches upstream data for about two minutes. */
const DEFAULT_IMAGE_CACHE_TTL_MS = 120_000;
const MAX_IMAGE_CACHE_TTL_MS = 600_000;
const MAX_IMAGE_CACHE_ENTRIES = 48;
const MAX_IMAGE_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_INPUT_PIXELS = 24_000_000;
/** One 429 stops all BrawlTools calls until the cooldown expires. */
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const TAG_PATTERN = /^[0289CGJLPQRUVY]{3,10}$/;
const NUMERIC_ID_PATTERN = /^\d{1,12}$/;

/**
 * Every `/me image` preset tries BrawlTools first. `history` has no exact
 * BrawlTools counterpart, so it uses their Last Matches image (15); the local
 * renderer remains the fallback.
 */
export const BRAWLTOOLS_IMAGE_OPTIONS = {
  profile: 1,
  brawler: 3,
  rank: 4,
  trophies: 8,
  highest: 9,
  season: 10,
  history: 15,
  win_rate: 14,
  match_card: 16,
  last_matches: 15,
} as const;

export type BrawlToolsImageMode = keyof typeof BRAWLTOOLS_IMAGE_OPTIONS;

/** BrawlTools chart options used by `/me chart`. */
export const BRAWLTOOLS_CHART_OPTIONS = {
  trophies: 1,
  activity: 2,
  monthly_activity: 3,
  vs_wins: 4,
  solo_wins: 5,
  duo_wins: 6,
  mastery: 7,
  fame: 8,
  record: 9,
} as const;

export type BrawlToolsChartMode = keyof typeof BRAWLTOOLS_CHART_OPTIONS;

/** Return the BrawlTools option for a `/me image` mode, or `null` if unsupported. */
export function brawlToolsImageOptionForMode(mode: string): number | null {
  return Object.prototype.hasOwnProperty.call(BRAWLTOOLS_IMAGE_OPTIONS, mode)
    ? BRAWLTOOLS_IMAGE_OPTIONS[mode as BrawlToolsImageMode]
    : null;
}

/** Return the BrawlTools chart option for a `/me chart` type, or `null`. */
export function brawlToolsChartOptionForMode(mode: string): number | null {
  return Object.prototype.hasOwnProperty.call(BRAWLTOOLS_CHART_OPTIONS, mode)
    ? BRAWLTOOLS_CHART_OPTIONS[mode as BrawlToolsChartMode]
    : null;
}

function readEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
}

function readTimeoutMs(): number {
  const raw = readEnv('BRAWLTOOLS_TIMEOUT_MS');
  if (raw === undefined) return DEFAULT_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.trunc(parsed)));
}

function readImageCacheTtlMs(): number {
  const raw = readEnv('BRAWLTOOLS_IMAGE_CACHE_TTL_MS');
  if (raw === undefined) return DEFAULT_IMAGE_CACHE_TTL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_IMAGE_CACHE_TTL_MS;
  return Math.min(MAX_IMAGE_CACHE_TTL_MS, Math.trunc(parsed));
}

/**
 * Successful BrawlTools images are reused briefly. This avoids a second
 * multi-second image generation round-trip when a member switches presets on
 * the same posted card. Failures are never cached.
 */
const imageCache = new Map<string, { expiresAt: number; image: Buffer }>();
let imageCacheBytes = 0;

const inFlightImages = new Map<string, Promise<Buffer | null>>();
let rateLimitedUntil = 0;
let rateLimitLogged = false;

export function clearBrawlToolsImageCache(): void {
  imageCache.clear();
  imageCacheBytes = 0;
  inFlightImages.clear();
}

/** Test/ops hook to clear the shared rate-limit breaker. */
export function resetBrawlToolsRateLimit(): void {
  rateLimitedUntil = 0;
  rateLimitLogged = false;
}

export function isBrawlToolsRateLimited(now = Date.now()): boolean {
  return now < rateLimitedUntil;
}

function imageCacheKey(
  baseUrl: string,
  path: string,
  query: Readonly<Record<string, number | string | null | undefined>>,
  keyed: boolean,
): string {
  return `${baseUrl}|${path}|${JSON.stringify(query)}|${keyed ? 'keyed' : 'anon'}`;
}

function pruneImageCache(): void {
  while (
    imageCache.size > MAX_IMAGE_CACHE_ENTRIES ||
    imageCacheBytes > MAX_IMAGE_CACHE_BYTES
  ) {
    const oldest = imageCache.entries().next().value;
    if (oldest === undefined) break;
    imageCache.delete(oldest[0]);
    imageCacheBytes -= oldest[1].image.byteLength;
  }
}

function readImageCache(key: string): Buffer | null {
  const hit = imageCache.get(key);
  if (hit === undefined) return null;
  if (hit.expiresAt <= Date.now()) {
    imageCache.delete(key);
    imageCacheBytes -= hit.image.byteLength;
    return null;
  }
  return Buffer.from(hit.image);
}

function writeImageCache(key: string, image: Buffer): void {
  const ttl = readImageCacheTtlMs();
  if (ttl === 0) return;
  const existing = imageCache.get(key);
  if (existing !== undefined) {
    imageCache.delete(key);
    imageCacheBytes -= existing.image.byteLength;
  }
  const copy = Buffer.from(image);
  imageCache.set(key, { expiresAt: Date.now() + ttl, image: copy });
  imageCacheBytes += copy.byteLength;
  pruneImageCache();
}

function redact(message: string, secret: string | undefined): string {
  return secret !== undefined && message.includes(secret)
    ? message.split(secret).join('[REDACTED]')
    : message;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function int(value: unknown): number | null {
  const parsed = num(value);
  return parsed === null ? null : Math.trunc(parsed);
}

function array(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function normalizedNumericId(value: number | string): string | null {
  const text = String(value).trim();
  return NUMERIC_ID_PATTERN.test(text) ? text : null;
}

/** Compact brawler fields used by the text-only Classic Player card. */
export interface BrawlToolsPlayerSummaryBrawler {
  readonly power: number | null;
  readonly starPowers: number;
  readonly gadgets: number;
  readonly gears: number;
  readonly hyperCharges: number;
}

/**
 * Free `/players/{tag}` JSON used only for fields official stored data cannot
 * prove (play time, creation year, records and mastery). Every field is
 * nullable so the embed can omit anything BrawlTools did not return.
 */
export interface BrawlToolsPlayerSummary {
  readonly tag: string;
  readonly name: string | null;
  readonly trophies: number | null;
  readonly highestTrophies: number | null;
  readonly totalPrestigeLevel: number | null;
  readonly rankedPoints: number | null;
  readonly highestSeasonRankedPoints: number | null;
  readonly highestRankedPoints: number | null;
  readonly seasonHighestTrophies: number | null;
  readonly expLevel: number | null;
  readonly creationYear: number | null;
  /** Total played hours, not hours remaining in the current day. */
  readonly playedHours: number | null;
  readonly soloVictories: number | null;
  readonly duoVictories: number | null;
  readonly threeVsThreeVictories: number | null;
  readonly highestWinStreak: number | null;
  readonly masteryPoints: number | null;
  readonly recordRank: number | null;
  readonly recordPoints: number | null;
  readonly isQualifiedFromChampionshipChallenge: boolean | null;
  readonly fameTierName: string | null;
  readonly famePoints: number | null;
  readonly club: { readonly name: string | null; readonly tag: string | null } | null;
  readonly brawlers: readonly BrawlToolsPlayerSummaryBrawler[];
}

export interface BrawlToolsRankedPoint {
  readonly timestamp: number;
  readonly season: number;
  readonly rank: number | null;
  readonly points: number | null;
  readonly trophies: number | null;
}

export interface BrawlToolsRankedSeason {
  readonly season: number;
  readonly entries: number;
  readonly firstTimestamp: number;
  readonly lastTimestamp: number;
  readonly start: { readonly rank: number | null; readonly points: number | null };
  readonly end: { readonly rank: number | null; readonly points: number | null };
  readonly highest: { readonly rank: number | null; readonly points: number | null };
}

export interface BrawlToolsRankedHistory {
  readonly season: number | null;
  readonly entries: number;
  readonly seasons: readonly BrawlToolsRankedSeason[];
  readonly items: readonly BrawlToolsRankedPoint[];
}

export interface BrawlToolsTrophySeason {
  readonly trophySeason: number;
  readonly timestamp: number;
  readonly trophyStart: number | null;
  readonly trophyEnd: number | null;
  readonly push: number | null;
}

export interface BrawlToolsPushEntry {
  readonly id: number;
  readonly trophies: number | null;
  readonly highestTrophies: number | null;
}

export interface BrawlToolsClubHistoryPoint {
  readonly timestamp: number;
  readonly trophies: number | null;
  readonly threeVsThreeWins: number | null;
  readonly soloWins: number | null;
  readonly duoWins: number | null;
  readonly members: number | null;
  readonly vices: number | null;
  readonly elders: number | null;
}

export interface BrawlToolsClubLogEntry {
  readonly type: string;
  readonly timestamp: number;
  readonly playerTag: string | null;
  readonly playerName: string | null;
  readonly role: string | null;
  readonly joined: boolean | null;
}

export interface BrawlToolsPlayerHistoryPoint {
  readonly timestamp: number;
  readonly trophies: number | null;
}

export interface BrawlToolsChartRange {
  /** `DD.MM.YY` or `DD.MM.YYYY`, as accepted by the BrawlTools chart API. */
  readonly from?: string | null;
  /** `DD.MM.YY` or `DD.MM.YYYY`, as accepted by the BrawlTools chart API. */
  readonly to?: string | null;
}

export interface BrawlToolsClientOptions {
  /** Defaults to `BRAWLTOOLS_API_KEY`. Kept separate from BRAWL_STARS_API_KEY. */
  readonly apiKey?: string | null;
  /** Defaults to `BRAWLTOOLS_BASE_URL`, then the public BrawlTools base URL. */
  readonly baseUrl?: string;
  /** Defaults to `BRAWLTOOLS_CDN_BASE_URL`, then the public CDN base URL. */
  readonly cdnBaseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
}

export interface BrawlToolsClient {
  fetchPlayerSummary(tag: string): Promise<BrawlToolsPlayerSummary | null>;
  fetchPlayerImage(tag: string, option: number, battle?: string | null): Promise<Buffer | null>;
  fetchPlayerChart(tag: string, option: number): Promise<Buffer | null>;
  fetchClubImage(tag: string, option: number): Promise<Buffer | null>;
  fetchClubChart(tag: string, option: number, range?: BrawlToolsChartRange): Promise<Buffer | null>;
  fetchRankedHistory(tag: string, options?: { readonly season?: number; readonly limit?: number }): Promise<BrawlToolsRankedHistory | null>;
  fetchTrophySeasonHistory(tag: string, options?: { readonly season?: number; readonly limit?: number }): Promise<readonly BrawlToolsTrophySeason[] | null>;
  fetchPushStats(tag: string): Promise<readonly BrawlToolsPushEntry[] | null>;
  fetchClubHistory(tag: string, limit?: number): Promise<readonly BrawlToolsClubHistoryPoint[] | null>;
  fetchClubLog(tag: string, limit?: number): Promise<readonly BrawlToolsClubLogEntry[] | null>;
  fetchPlayerHistory(tag: string, limit?: number): Promise<readonly BrawlToolsPlayerHistoryPoint[] | null>;
  cdnBrawlerPortraitUrl(brawlerId: number | string, variant?: 'borders' | 'borderless' | 'emoji' | 'model'): string | null;
  cdnPlayerIconUrl(iconId: number | string): string | null;
  cdnClubBadgeUrl(badgeId: number | string): string | null;
  cdnStarPowerUrl(id: number | string): string | null;
  cdnGadgetUrl(id: number | string): string | null;
  cdnHyperChargeUrl(brawlerId: number | string): string | null;
  cdnGearUrl(id: number | string): string | null;
  cdnMapUrl(id: number | string): string | null;
  cdnGameModeUrl(idOrHash: number | string): string | null;
}

/**
 * True when a BrawlTools key is available. Premium JSON endpoints are skipped
 * when this is false so a keyless bot never burns request budget or logs 403s.
 */
export function hasBrawlToolsApiKey(options: { readonly apiKey?: string | null } = {}): boolean {
  if (options.apiKey === null) return false;
  const configured = options.apiKey ?? readEnv('BRAWLTOOLS_API_KEY');
  return configured !== undefined;
}

export function createBrawlToolsClient(options: BrawlToolsClientOptions = {}): BrawlToolsClient {
  const apiKey = options.apiKey === null ? undefined : (options.apiKey ?? readEnv('BRAWLTOOLS_API_KEY'));
  const baseUrl = (options.baseUrl ?? readEnv('BRAWLTOOLS_BASE_URL') ?? DEFAULT_BASE_URL).replace(
    /\/+$/,
    '',
  );
  const cdnBaseUrl = (
    options.cdnBaseUrl ??
    readEnv('BRAWLTOOLS_CDN_BASE_URL') ??
    DEFAULT_CDN_BASE_URL
  ).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? readTimeoutMs();
  const fetchFn: typeof fetch = options.fetchFn ?? globalThis.fetch;

  function validTag(tag: string): string | null {
    const normalized = normalizeBrawlTag(tag);
    return TAG_PATTERN.test(normalized) ? normalized : null;
  }

  function buildUrl(
    path: string,
    query: Readonly<Record<string, number | string | null | undefined>> = {},
  ): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== null && value !== undefined && value !== '') {
        params.set(key, String(value));
      }
    }
    const suffix = params.toString();
    return `${baseUrl}${path}${suffix === '' ? '' : `?${suffix}`}`;
  }

  async function cancelBody(response: Response): Promise<void> {
    try {
      await response.body?.cancel();
    } catch {
      // A body that cannot be cancelled is already unusable; never mask the
      // original rate-limit or HTTP failure with a cleanup error.
    }
  }

  /** Read a body inside the request timeout, rejecting oversized streams early. */
  async function readBoundedBody(
    response: Response,
    maxBytes: number,
    label: string,
  ): Promise<Buffer | null> {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      logger.warn(`BrawlTools ${label} declared an oversized body; using local data`, {
        bytes: declared,
      });
      await cancelBody(response);
      return null;
    }

    const reader = response.body?.getReader();
    if (reader === undefined) {
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
        logger.warn(`BrawlTools ${label} had an unusable size; using local data`, {
          bytes: bytes.byteLength,
        });
        return null;
      }
      return bytes;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          logger.warn(`BrawlTools ${label} stream exceeded its size limit; using local data`, {
            bytes: total,
          });
          return null;
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // cancel() may already have released the lock.
      }
    }
    if (total === 0) {
      logger.warn(`BrawlTools ${label} returned an empty body; using local data`);
      return null;
    }
    return Buffer.concat(chunks, total);
  }

  /**
   * Shared GET with header auth, one 429 breaker, and a timeout that covers the
   * full body read. Callers get bytes rather than a live Response so no read can
   * outlive the AbortController timer.
   */
  async function get(
    path: string,
    query: Readonly<Record<string, number | string | null | undefined>>,
    label: string,
    maxBytes: number,
  ): Promise<{ readonly bytes: Buffer; readonly contentType: string } | null> {
    const now = Date.now();
    if (now < rateLimitedUntil) return null;
    if (rateLimitLogged) rateLimitLogged = false;

    const headers: Record<string, string> = { Accept: 'application/json, image/png, image/jpeg' };
    if (apiKey !== undefined) headers['X-API-Key'] = apiKey;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchFn(buildUrl(path, query), {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        if (response.status === 429) {
          rateLimitedUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
          if (!rateLimitLogged) {
            logger.warn(`BrawlTools ${label} rate-limited; pausing enrichment`, {
              status: response.status,
            });
            rateLimitLogged = true;
          }
        } else {
          logger.warn(`BrawlTools ${label} unavailable; using local data`, {
            status: response.status,
          });
        }
        await cancelBody(response);
        return null;
      }
      const bytes = await readBoundedBody(response, maxBytes, label);
      if (bytes === null) return null;
      return { bytes, contentType: response.headers.get('content-type') ?? '' };
    } catch (error) {
      logger.warn(`BrawlTools ${label} failed; using local data`, {
        error: redact(error instanceof Error ? error.message : String(error), apiKey),
      });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function getJson(
    path: string,
    query: Readonly<Record<string, number | string | null | undefined>>,
    label: string,
  ): Promise<unknown | null> {
    const body = await get(path, query, label, MAX_JSON_BYTES);
    if (body === null) return null;
    const contentType = body.contentType.split(';')[0]?.trim().toLowerCase();
    if (contentType !== 'application/json' && !contentType?.includes('json')) {
      logger.warn(`BrawlTools ${label} returned an unexpected content type; using local data`, {
        contentType: contentType ?? null,
      });
      return null;
    }
    try {
      const text = body.bytes.toString('utf8');
      if (text.length === 0 || body.bytes.byteLength > MAX_JSON_BYTES) return null;
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed) || num(parsed.timestamp) === null || !isRecord(parsed.data)) return null;
      return parsed.data;
    } catch (error) {
      logger.warn(`BrawlTools ${label} returned invalid JSON; using local data`, {
        error: redact(error instanceof Error ? error.message : String(error), apiKey),
      });
      return null;
    }
  }

  async function fetchPng(
    path: string,
    query: Readonly<Record<string, number | string | null | undefined>>,
    label: string,
  ): Promise<Buffer | null> {
    const body = await get(path, query, label, MAX_IMAGE_BYTES);
    if (body === null) return null;
    const contentType = body.contentType.split(';')[0]?.trim().toLowerCase();
    if (contentType !== 'image/png' && contentType !== 'image/jpeg') {
      logger.warn(`BrawlTools ${label} returned an unexpected content type; using local image`, {
        contentType: contentType ?? null,
      });
      return null;
    }
    try {
      return await sharp(body.bytes, { limitInputPixels: MAX_INPUT_PIXELS }).png().toBuffer();
    } catch (error) {
      logger.warn(`BrawlTools ${label} image failed; using local image`, {
        error: redact(error instanceof Error ? error.message : String(error), apiKey),
      });
      return null;
    }
  }

  async function getPng(
    path: string,
    query: Readonly<Record<string, number | string | null | undefined>>,
    label: string,
  ): Promise<Buffer | null> {
    // Only successful, validated PNGs are cached. The key includes the base URL
    // and whether a key was configured, but never the secret itself.
    const cacheKey = imageCacheKey(baseUrl, path, query, apiKey !== undefined);
    const cached = readImageCache(cacheKey);
    if (cached !== null) return cached;

    const pending = inFlightImages.get(cacheKey);
    if (pending !== undefined) return pending;
    const task = fetchPng(path, query, label).then((image) => {
      if (image !== null) writeImageCache(cacheKey, image);
      return image;
    });
    inFlightImages.set(cacheKey, task);
    try {
      return await task;
    } finally {
      if (inFlightImages.get(cacheKey) === task) inFlightImages.delete(cacheKey);
    }
  }

  function cdn(path: string, id: number | string): string | null {
    const normalized = normalizedNumericId(id);
    return normalized === null ? null : `${cdnBaseUrl}/${path}/${normalized}.png`;
  }

  return {
    async fetchPlayerSummary(tag) {
      const normalized = validTag(tag);
      if (normalized === null) return null;
      const data = await getJson(`/players/%23${normalized}`, {}, 'player summary');
      if (!isRecord(data)) return null;
      const club = isRecord(data.club)
        ? { name: str(data.club.name), tag: str(data.club.tag) }
        : null;
      const count = (value: unknown): number =>
        Array.isArray(value) ? value.length : (int(value) ?? 0);
      const flag = (value: unknown): boolean | null =>
        typeof value === 'boolean' ? value : null;
      const brawlers = array(data.brawlers)
        .map((entry): BrawlToolsPlayerSummaryBrawler | null => {
          if (!isRecord(entry)) return null;
          return {
            power: int(entry.power),
            starPowers: count(entry.starPowers),
            gadgets: count(entry.gadgets),
            gears: count(entry.gears),
            hyperCharges: count(entry.hyperCharges),
          };
        })
        .filter((entry): entry is BrawlToolsPlayerSummaryBrawler => entry !== null);
      return {
        tag: normalized,
        name: str(data.name),
        trophies: int(data.trophies),
        highestTrophies: int(data.highestTrophies),
        totalPrestigeLevel: int(data.totalPrestigeLevel),
        rankedPoints: int(data.rankedPoints),
        highestSeasonRankedPoints: int(data.highestSeasonRankedPoints),
        highestRankedPoints: int(data.highestRankedPoints),
        seasonHighestTrophies: int(data.seasonHighestTrophies),
        expLevel: int(data.expLevel),
        creationYear: int(data.creationYear),
        playedHours: num(data.playedHours),
        soloVictories: int(data.soloVictories),
        duoVictories: int(data.duoVictories),
        threeVsThreeVictories: int(data['3vs3Victories']),
        highestWinStreak: int(data.highestWinStreak),
        masteryPoints: int(data.masteryPoints),
        recordRank: int(data.recordRank),
        recordPoints: int(data.recordPoints),
        isQualifiedFromChampionshipChallenge: flag(data.isQualifiedFromChampionshipChallenge),
        fameTierName: str(data.fameTierName),
        famePoints: int(data.famePoints),
        club,
        brawlers,
      };
    },

    fetchPlayerImage(tag, option, battle = null) {
      const normalized = validTag(tag);
      if (normalized === null || !Number.isInteger(option) || option <= 0) return Promise.resolve(null);
      return getPng(`/players/%23${normalized}/image`, { option, battle }, 'player image');
    },

    fetchPlayerChart(tag, option) {
      const normalized = validTag(tag);
      if (normalized === null || !Number.isInteger(option) || option <= 0) return Promise.resolve(null);
      return getPng(`/players/%23${normalized}/chart`, { option }, 'player chart');
    },

    fetchClubImage(tag, option) {
      const normalized = validTag(tag);
      if (normalized === null || !Number.isInteger(option) || option <= 0) return Promise.resolve(null);
      return getPng(`/clubs/%23${normalized}/image`, { option }, 'club image');
    },

    fetchClubChart(tag, option, range = {}) {
      const normalized = validTag(tag);
      if (normalized === null || !Number.isInteger(option) || option <= 0) return Promise.resolve(null);
      return getPng(
        `/clubs/%23${normalized}/chart`,
        { option, from: range.from ?? null, to: range.to ?? null },
        'club chart',
      );
    },

    async fetchRankedHistory(tag, requestOptions = {}) {
      const normalized = validTag(tag);
      if (normalized === null) return null;
      const data = await getJson(
        `/players/%23${normalized}/history/ranked`,
        { season: requestOptions.season ?? null, limit: requestOptions.limit ?? 30 },
        'ranked history',
      );
      if (!isRecord(data)) return null;
      const seasons = array(data.seasons)
        .map((entry): BrawlToolsRankedSeason | null => {
          if (!isRecord(entry)) return null;
          const season = int(entry.season);
          const entries = int(entry.entries);
          const firstTimestamp = int(entry.firstTimestamp);
          const lastTimestamp = int(entry.lastTimestamp);
          if (season === null || entries === null || firstTimestamp === null || lastTimestamp === null) return null;
          const state = (value: unknown): { rank: number | null; points: number | null } => {
            if (!isRecord(value)) return { rank: null, points: null };
            return { rank: int(value.rank), points: int(value.points) };
          };
          return {
            season,
            entries,
            firstTimestamp,
            lastTimestamp,
            start: state(entry.start),
            end: state(entry.end),
            highest: state(entry.highest),
          };
        })
        .filter((entry): entry is BrawlToolsRankedSeason => entry !== null);
      const items = array(data.items)
        .map((entry): BrawlToolsRankedPoint | null => {
          if (!isRecord(entry)) return null;
          const timestamp = int(entry.timestamp);
          const season = int(entry.season);
          if (timestamp === null || season === null) return null;
          return {
            timestamp,
            season,
            rank: int(entry.rank),
            points: int(entry.points),
            trophies: int(entry.trophies),
          };
        })
        .filter((entry): entry is BrawlToolsRankedPoint => entry !== null);
      return {
        season: int(data.season),
        entries: int(data.entries) ?? 0,
        seasons,
        items,
      };
    },

    async fetchTrophySeasonHistory(tag, requestOptions = {}) {
      const normalized = validTag(tag);
      if (normalized === null) return null;
      const data = await getJson(
        `/players/%23${normalized}/history/seasons`,
        { season: requestOptions.season ?? null, limit: requestOptions.limit ?? 12 },
        'trophy season history',
      );
      if (!isRecord(data)) return null;
      return array(data.items)
        .map((entry): BrawlToolsTrophySeason | null => {
          if (!isRecord(entry)) return null;
          const trophySeason = int(entry.trophySeason);
          const timestamp = int(entry.timestamp);
          if (trophySeason === null || timestamp === null) return null;
          return {
            trophySeason,
            timestamp,
            trophyStart: int(entry.trophyStart),
            trophyEnd: int(entry.trophyEnd),
            push: int(entry.push),
          };
        })
        .filter((entry): entry is BrawlToolsTrophySeason => entry !== null);
    },

    async fetchPushStats(tag) {
      const normalized = validTag(tag);
      if (normalized === null) return null;
      const data = await getJson(`/players/%23${normalized}/push`, {}, 'push stats');
      if (!isRecord(data)) return null;
      return array(data.brawlerDaily)
        .map((entry): BrawlToolsPushEntry | null => {
          if (!isRecord(entry)) return null;
          const id = int(entry.id);
          if (id === null) return null;
          return { id, trophies: int(entry.trophies), highestTrophies: int(entry.highestTrophies) };
        })
        .filter((entry): entry is BrawlToolsPushEntry => entry !== null);
    },

    async fetchClubHistory(tag, limit = 25) {
      const normalized = validTag(tag);
      if (normalized === null) return null;
      const data = await getJson(
        `/clubs/%23${normalized}/history`,
        { limit: Math.min(Math.max(Math.trunc(limit), 1), 60) },
        'club history',
      );
      if (!isRecord(data)) return null;
      return array(data.items)
        .map((entry): BrawlToolsClubHistoryPoint | null => {
          if (!isRecord(entry)) return null;
          const timestamp = int(entry.timestamp);
          if (timestamp === null) return null;
          return {
            timestamp,
            trophies: int(entry.trophies),
            threeVsThreeWins: int(entry['3vs3Wins']),
            soloWins: int(entry.soloWins),
            duoWins: int(entry.duoWins),
            members: int(entry.members),
            vices: int(entry.vices),
            elders: int(entry.elders),
          };
        })
        .filter((entry): entry is BrawlToolsClubHistoryPoint => entry !== null);
    },

    async fetchClubLog(tag, limit = 25) {
      const normalized = validTag(tag);
      if (normalized === null) return null;
      const data = await getJson(
        `/clubs/%23${normalized}/log`,
        { limit: Math.min(Math.max(Math.trunc(limit), 1), 100) },
        'club log',
      );
      if (!isRecord(data)) return null;
      return array(data.items)
        .map((entry): BrawlToolsClubLogEntry | null => {
          if (!isRecord(entry)) return null;
          const type = str(entry.type);
          const timestamp = int(entry.timestamp);
          if (type === null || timestamp === null) return null;
          const detail = isRecord(entry.data) ? entry.data : {};
          const player = isRecord(detail.player) ? detail.player : {};
          const joined = typeof detail.joined === 'boolean' ? detail.joined : null;
          return {
            type,
            timestamp,
            playerTag: str(player.tag),
            playerName: str(player.name),
            role: str(player.role),
            joined,
          };
        })
        .filter((entry): entry is BrawlToolsClubLogEntry => entry !== null);
    },

    async fetchPlayerHistory(tag, limit = 200) {
      const normalized = validTag(tag);
      if (normalized === null) return null;
      const data = await getJson(
        `/players/%23${normalized}/history`,
        { limit: Math.min(Math.max(Math.trunc(limit), 1), 200) },
        'player history',
      );
      if (!isRecord(data)) return null;
      return array(data.items)
        .map((entry): BrawlToolsPlayerHistoryPoint | null => {
          if (!isRecord(entry)) return null;
          const timestamp = int(entry.timestamp);
          if (timestamp === null) return null;
          return { timestamp, trophies: int(entry.trophies) };
        })
        .filter((entry): entry is BrawlToolsPlayerHistoryPoint => entry !== null);
    },

    cdnBrawlerPortraitUrl(brawlerId, variant = 'borders') {
      return cdn(`brawlers/${variant}`, brawlerId);
    },
    cdnPlayerIconUrl(iconId) {
      return cdn('player-icons', iconId);
    },
    cdnClubBadgeUrl(badgeId) {
      return cdn('club-badges', badgeId);
    },
    cdnStarPowerUrl(id) {
      return cdn('star-powers/regular', id);
    },
    cdnGadgetUrl(id) {
      return cdn('gadgets/regular', id);
    },
    cdnHyperChargeUrl(brawlerId) {
      return cdn('hypercharges', brawlerId);
    },
    cdnGearUrl(id) {
      return cdn('gears/regular', id);
    },
    cdnMapUrl(id) {
      return cdn('maps', id);
    },
    cdnGameModeUrl(idOrHash) {
      if (typeof idOrHash === 'string' && /^[a-z0-9_-]{1,40}$/.test(idOrHash)) {
        return `${cdnBaseUrl}/game-modes/${idOrHash}.png`;
      }
      return cdn('game-modes/regular', idOrHash);
    },
  };
}
