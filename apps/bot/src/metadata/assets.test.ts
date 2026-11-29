import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrawlApiClient } from '@brawlhub/brawlapi';
import {
  resetGameAssetsClient,
  resolveAccessoryImageUrl,
  resolveBrawlerPortraitUrl,
  resolveClubBadgeUrl,
  resolveGameModeImageUrl,
  resolveMapImageUrl,
  resolvePlayerIconUrl,
} from './assets';

function clientReturning(resolver: BrawlApiClient['resolveGameAssets']): BrawlApiClient {
  return {
    getIconCatalog: vi.fn(async () => ({ player: {}, club: {} })) as never,
    getBrawlerAssets: vi.fn(async () => []),
    getGameModeAssets: vi.fn(async () => []),
    getMapAssets: vi.fn(async () => []),
    playerIconUrl: vi.fn(() => null),
    clubBadgeUrl: vi.fn(() => null),
    resolveGameAssets: resolver,
    clearCache: vi.fn(),
  };
}

const tools = {
  cdnBrawlerPortraitUrl: vi.fn((id: number | string) => `https://cdn.test/brawlers/${id}.png`),
  cdnPlayerIconUrl: vi.fn((id: number | string) => `https://cdn.test/player-icons/${id}.png`),
  cdnClubBadgeUrl: vi.fn((id: number | string) => `https://cdn.test/club-badges/${id}.png`),
  cdnStarPowerUrl: vi.fn((id: number | string) => `https://cdn.test/star-powers/${id}.png`),
  cdnGadgetUrl: vi.fn((id: number | string) => `https://cdn.test/gadgets/${id}.png`),
  cdnHyperChargeUrl: vi.fn((id: number | string) => `https://cdn.test/hypercharges/${id}.png`),
  cdnGearUrl: vi.fn((id: number | string) => `https://cdn.test/gears/${id}.png`),
  cdnMapUrl: vi.fn((id: number | string) => `https://cdn.test/maps/${id}.png`),
  cdnGameModeUrl: vi.fn((id: number | string) => `https://cdn.test/game-modes/${id}.png`),
};

beforeEach(() => {
  resetGameAssetsClient();
  vi.clearAllMocks();
});

describe('static asset enrichment', () => {
  it('resolves a club badge from BrawlAPI', async () => {
    const client = clientReturning(vi.fn(async () => ({
      playerIconUrl: null,
      clubBadgeUrl: 'https://cdn.example.test/club/1.png',
      brawlerImageUrl: null,
      mapImageUrl: null,
      gameModeImageUrl: null,
      gameModeColor: null,
    })));

    expect(await resolveClubBadgeUrl(8000001, { client, tools })).toBe(
      'https://cdn.example.test/club/1.png',
    );
    expect(client.resolveGameAssets).toHaveBeenCalledWith({ clubBadgeId: 8000001 });
    expect(tools.cdnClubBadgeUrl).not.toHaveBeenCalled();
  });

  it('resolves a player icon from BrawlAPI', async () => {
    const client = clientReturning(vi.fn(async () => ({
      playerIconUrl: 'https://cdn.example.test/player/1.png',
      clubBadgeUrl: null,
      brawlerImageUrl: null,
      mapImageUrl: null,
      gameModeImageUrl: null,
      gameModeColor: null,
    })));

    expect(await resolvePlayerIconUrl(28000003, { client, tools })).toBe(
      'https://cdn.example.test/player/1.png',
    );
    expect(client.resolveGameAssets).toHaveBeenCalledWith({ playerIconId: 28000003 });
    expect(tools.cdnPlayerIconUrl).not.toHaveBeenCalled();
  });

  it('resolves a brawler portrait using static BrawlAPI metadata first', async () => {
    const client = clientReturning(vi.fn(async () => ({
      playerIconUrl: null,
      clubBadgeUrl: null,
      brawlerImageUrl: 'https://cdn.example.test/brawlers/16000000.png',
      mapImageUrl: null,
      gameModeImageUrl: null,
      gameModeColor: null,
    })));

    expect(await resolveBrawlerPortraitUrl('Shelly', { client, tools, brawlerId: 16000000 })).toBe(
      'https://cdn.example.test/brawlers/16000000.png',
    );
    expect(client.resolveGameAssets).toHaveBeenCalledWith({ brawlerName: 'Shelly' });
    expect(tools.cdnBrawlerPortraitUrl).not.toHaveBeenCalled();
  });

  it('uses BrawlTools CDN when BrawlAPI fails and an official id exists', async () => {
    const client = clientReturning(vi.fn(async () => {
      throw new Error('brawlapi down');
    }));

    expect(await resolveBrawlerPortraitUrl('Shelly', { client, tools, brawlerId: 16000000 })).toBe(
      'https://cdn.test/brawlers/16000000.png',
    );
    expect(await resolveBrawlerPortraitUrl('Shelly', { client, tools })).toBeNull();
    expect(await resolveClubBadgeUrl(8000001, { client, tools })).toBe(
      'https://cdn.test/club-badges/8000001.png',
    );
    expect(await resolvePlayerIconUrl(28000003, { client, tools })).toBe(
      'https://cdn.test/player-icons/28000003.png',
    );
  });

  it('treats BrawlAPI Brawlify fallbacks as misses', async () => {
    const client = clientReturning(vi.fn(async () => ({
      playerIconUrl: 'https://cdn.brawlify.com/profile-icons/regular/1.png',
      clubBadgeUrl: 'https://cdn.brawlify.com/club-badges/regular/1.png',
      brawlerImageUrl: 'https://cdn.brawlify.com/brawlers/regular/1.png',
      mapImageUrl: 'https://cdn.brawlify.com/maps/regular/1.png',
      gameModeImageUrl: 'https://cdn.brawlify.com/game-modes/regular/1.png',
      gameModeColor: null,
    })));

    expect(await resolveClubBadgeUrl(1, { client, tools })).toBe('https://cdn.test/club-badges/1.png');
    expect(await resolvePlayerIconUrl(1, { client, tools })).toBe('https://cdn.test/player-icons/1.png');
    expect(await resolveBrawlerPortraitUrl('Shelly', { client, tools, brawlerId: 16000000 })).toBe(
      'https://cdn.test/brawlers/16000000.png',
    );
    expect(resolveMapImageUrl('https://cdn.brawlify.com/maps/regular/1.png', 15000026, { tools })).toBe(
      'https://cdn.test/maps/15000026.png',
    );
    expect(
      resolveGameModeImageUrl('https://cdn.brawlify.com/game-modes/regular/1.png', 'brawlBall', {
        tools,
      }),
    ).toBe('https://cdn.test/game-modes/brawlBall.png');
  });

  it('resolves accessory images from official ids', () => {
    expect(resolveAccessoryImageUrl('starPower', 2, 16000000, { tools })).toBe(
      'https://cdn.test/star-powers/2.png',
    );
    expect(resolveAccessoryImageUrl('gadget', 1, 16000000, { tools })).toBe(
      'https://cdn.test/gadgets/1.png',
    );
    expect(resolveAccessoryImageUrl('gear', 3, 16000000, { tools })).toBe(
      'https://cdn.test/gears/3.png',
    );
    expect(resolveAccessoryImageUrl('hyperCharge', null, 16000000, { tools })).toBe(
      'https://cdn.test/hypercharges/16000000.png',
    );
    expect(resolveAccessoryImageUrl('gear', null, null, { tools })).toBeNull();
  });

  it('returns null when no icon id is available', async () => {
    const client = clientReturning(vi.fn(async () => {
      throw new Error('should not be called');
    }));

    expect(await resolveClubBadgeUrl(null, { client, tools })).toBeNull();
    expect(await resolvePlayerIconUrl(null, { client, tools })).toBeNull();
    expect(client.resolveGameAssets).not.toHaveBeenCalled();
  });
});
