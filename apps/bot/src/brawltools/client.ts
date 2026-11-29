import { createLogger } from '@brawlhub/logging';
import sharp from 'sharp';
import { cleanTag } from '../discord/format.js';

/**
 * Optional BrawlTools image enhancer.
 *
 * The official Brawl Stars API remains the source of truth. This client is
 * deliberately fail-open: every failure returns `null` so the caller can keep
 * using the existing locally rendered image. BrawlTools rate limits, missing
 * keys and quota exhaustion must never break an official-data command.
 */

const logger = createLogger('bot');

const DEFAULT_BASE_URL = 'https://api.brawltools.net';
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_INPUT_PIXELS = 24_000_000;
const TAG_PATTERN = /^[0289CGJLPQRUVY]{3,10}$/;

/**
 * Every `/me image` preset now tries BrawlTools first. `history` has no exact
 * BrawlTools counterpart, so it uses their Last Matches image (15) as the
 * closest activity/history view; the local renderer remains the fallback.
 */
export const BRAWLTOOLS_IMAGE_OPTIONS = {
  profile: 1,
  brawler: 3,
  rank: 4,
  trophies: 8,
  highest: 9,
  season: 10,
  history: 15,
} as const;

export type BrawlToolsImageMode = keyof typeof BRAWLTOOLS_IMAGE_OPTIONS;

/** Return the BrawlTools option for a mode, or `null` when the mode stays local. */
export function brawlToolsImageOptionForMode(mode: string): number | null {
  return Object.prototype.hasOwnProperty.call(BRAWLTOOLS_IMAGE_OPTIONS, mode)
    ? BRAWLTOOLS_IMAGE_OPTIONS[mode as BrawlToolsImageMode]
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

function redact(message: string, secret: string | undefined): string {
  return secret !== undefined && message.includes(secret)
    ? message.split(secret).join('[REDACTED]')
    : message;
}

export interface BrawlToolsClientOptions {
  /** Defaults to `BRAWLTOOLS_API_KEY`. Kept separate from BRAWL_STARS_API_KEY. */
  readonly apiKey?: string | null;
  /** Defaults to `BRAWLTOOLS_BASE_URL`, then the public BrawlTools base URL. */
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
}

export interface BrawlToolsClient {
  /**
   * Fetch one BrawlTools player image as PNG bytes. Returns `null` for every
   * failure, including quota/rate-limit responses, so callers can fall back.
   */
  fetchPlayerImage(tag: string, option: number): Promise<Buffer | null>;
}

export function createBrawlToolsClient(options: BrawlToolsClientOptions = {}): BrawlToolsClient {
  const apiKey = options.apiKey === null ? undefined : (options.apiKey ?? readEnv('BRAWLTOOLS_API_KEY'));
  const baseUrl = (options.baseUrl ?? readEnv('BRAWLTOOLS_BASE_URL') ?? DEFAULT_BASE_URL).replace(
    /\/+$/,
    '',
  );
  const timeoutMs = options.timeoutMs ?? readTimeoutMs();
  const fetchFn: typeof fetch = options.fetchFn ?? globalThis.fetch;

  return {
    async fetchPlayerImage(tag: string, option: number): Promise<Buffer | null> {
      const normalized = cleanTag(tag);
      if (!TAG_PATTERN.test(normalized) || !Number.isInteger(option) || option <= 0) {
        return null;
      }

      // Header auth only: the key must never appear in a logged URL.
      const headers: Record<string, string> = { Accept: 'image/png,image/jpeg' };
      if (apiKey !== undefined) headers['X-API-Key'] = apiKey;

      const url = `${baseUrl}/players/%23${normalized}/image?option=${option}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetchFn(url, { method: 'GET', headers, signal: controller.signal });
        if (!response.ok) {
          logger.warn('BrawlTools image unavailable; using local image', {
            status: response.status,
            option,
          });
          return null;
        }

        const contentType = (response.headers.get('content-type') ?? '')
          .split(';')[0]
          ?.trim()
          .toLowerCase();
        if (contentType !== 'image/png' && contentType !== 'image/jpeg') {
          logger.warn('BrawlTools image returned an unexpected content type; using local image', {
            contentType: contentType ?? null,
            option,
          });
          return null;
        }

        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
          logger.warn('BrawlTools image had an unusable size; using local image', {
            bytes: bytes.length,
            option,
          });
          return null;
        }

        return await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS }).png().toBuffer();
      } catch (error) {
        logger.warn('BrawlTools image failed; using local image', {
          error: redact(error instanceof Error ? error.message : String(error), apiKey),
          option,
        });
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
