import {
  createBrawlApiClient,
  type BrawlApiClient,
} from '@brawlhub/brawlapi';
import { createBrawlToolsClient, type BrawlToolsClient } from '../brawltools/client.js';

/**
 * Process-wide BrawlAPI client. It is only ever used for static asset URLs;
 * official API data remains the source of truth for names and stats.
 */
let sharedClient: BrawlApiClient | null = null;

export function getGameAssetsClient(): BrawlApiClient {
  sharedClient ??= createBrawlApiClient();
  return sharedClient;
}

type CdnTools = Pick<
  BrawlToolsClient,
  | 'cdnBrawlerPortraitUrl'
  | 'cdnPlayerIconUrl'
  | 'cdnClubBadgeUrl'
  | 'cdnStarPowerUrl'
  | 'cdnGadgetUrl'
  | 'cdnHyperChargeUrl'
  | 'cdnGearUrl'
  | 'cdnMapUrl'
  | 'cdnGameModeUrl'
>;

export interface AssetLookupOptions {
  /** Injectable BrawlAPI client for tests. */
  readonly client?: BrawlApiClient;
  /** Injectable BrawlTools CDN URL builder for tests. */
  readonly tools?: CdnTools;
  /** Official brawler id, used only when BrawlAPI has no portrait. */
  readonly brawlerId?: number | null;
}

function toolsFor(options: AssetLookupOptions): CdnTools {
  return options.tools ?? createBrawlToolsClient();
}

function isBrawlifyFallback(url: string | null | undefined): boolean {
  return url !== null && url !== undefined && url.includes('cdn.brawlify.com');
}

function fallbackClubBadgeUrl(badgeId: number): string {
  return `https://cdn.brawlify.com/club-badges/regular/${badgeId}.png`;
}

function fallbackPlayerIconUrl(iconId: number): string {
  return `https://cdn.brawlify.com/profile-icons/regular/${iconId}.png`;
}

function secondaryClubBadgeUrl(badgeId: number, options: AssetLookupOptions): string {
  return toolsFor(options).cdnClubBadgeUrl(badgeId) ?? fallbackClubBadgeUrl(badgeId);
}

function secondaryPlayerIconUrl(iconId: number, options: AssetLookupOptions): string {
  return toolsFor(options).cdnPlayerIconUrl(iconId) ?? fallbackPlayerIconUrl(iconId);
}

/** Resolve a club badge thumbnail, degrading through BrawlTools CDN to Brawlify. */
export async function resolveClubBadgeUrl(
  badgeId: number | null,
  options: AssetLookupOptions = {},
): Promise<string | null> {
  if (badgeId === null) return null;
  try {
    const assets = await (options.client ?? getGameAssetsClient()).resolveGameAssets({
      clubBadgeId: badgeId,
    });
    if (assets.clubBadgeUrl !== null && !isBrawlifyFallback(assets.clubBadgeUrl)) {
      return assets.clubBadgeUrl;
    }
  } catch {
    // Static metadata is optional; use the secondary CDN source below.
  }
  return secondaryClubBadgeUrl(badgeId, options);
}

/** Resolve a player icon thumbnail, degrading through BrawlTools CDN to Brawlify. */
export async function resolvePlayerIconUrl(
  iconId: number | null,
  options: AssetLookupOptions = {},
): Promise<string | null> {
  if (iconId === null) return null;
  try {
    const assets = await (options.client ?? getGameAssetsClient()).resolveGameAssets({
      playerIconId: iconId,
    });
    if (assets.playerIconUrl !== null && !isBrawlifyFallback(assets.playerIconUrl)) {
      return assets.playerIconUrl;
    }
  } catch {
    // Static metadata is optional; use the secondary CDN source below.
  }
  return secondaryPlayerIconUrl(iconId, options);
}

/** Resolve a brawler portrait using BrawlAPI first and BrawlTools CDN on a miss. */
export async function resolveBrawlerPortraitUrl(
  brawlerName: string | null,
  options: AssetLookupOptions = {},
): Promise<string | null> {
  if (brawlerName === null || brawlerName.trim() === '') return null;
  let resolved: string | null = null;
  try {
    const assets = await (options.client ?? getGameAssetsClient()).resolveGameAssets({
      brawlerName,
    });
    if (!isBrawlifyFallback(assets.brawlerImageUrl)) resolved = assets.brawlerImageUrl;
  } catch {
    // Static metadata is optional; use the secondary CDN source below.
  }
  if (resolved !== null) return resolved;
  return options.brawlerId === null || options.brawlerId === undefined
    ? null
    : toolsFor(options).cdnBrawlerPortraitUrl(options.brawlerId);
}

/** Resolve a map image from BrawlTools CDN when BrawlAPI has no usable URL. */
export function resolveMapImageUrl(
  mapImageUrl: string | null,
  eventId: number | null,
  options: AssetLookupOptions = {},
): string | null {
  if (mapImageUrl !== null && !isBrawlifyFallback(mapImageUrl)) return mapImageUrl;
  if (eventId === null) return null;
  return toolsFor(options).cdnMapUrl(eventId);
}

/** Resolve a game-mode image from BrawlTools CDN when BrawlAPI has no usable URL. */
export function resolveGameModeImageUrl(
  modeImageUrl: string | null,
  rawMode: string,
  options: AssetLookupOptions = {},
): string | null {
  if (modeImageUrl !== null && !isBrawlifyFallback(modeImageUrl)) return modeImageUrl;
  if (rawMode.trim() === '') return null;
  return toolsFor(options).cdnGameModeUrl(rawMode);
}

/** Resolve an official accessory id through the BrawlTools CDN. */
export function resolveAccessoryImageUrl(
  kind: 'starPower' | 'gadget' | 'gear' | 'hyperCharge',
  accessoryId: number | null,
  brawlerId: number | null,
  options: AssetLookupOptions = {},
): string | null {
  if (kind === 'hyperCharge') {
    const id = brawlerId ?? accessoryId;
    return id === null ? null : toolsFor(options).cdnHyperChargeUrl(id);
  }
  if (accessoryId === null) return null;
  switch (kind) {
    case 'starPower':
      return toolsFor(options).cdnStarPowerUrl(accessoryId);
    case 'gadget':
      return toolsFor(options).cdnGadgetUrl(accessoryId);
    case 'gear':
      return toolsFor(options).cdnGearUrl(accessoryId);
  }
}

/** Test helper for resetting the shared client (also clears its cache). */
export function resetGameAssetsClient(): void {
  sharedClient?.clearCache();
  sharedClient = null;
}
