import { describe, expect, it, vi } from 'vitest';
import {
  EMPTY_ME_BRAWLTOOLS_VIEW,
  loadMeBrawlToolsView,
} from './brawltools-enrichment.js';
import type { BrawlToolsClient } from '../brawltools/client.js';

function tools(overrides: Partial<BrawlToolsClient> = {}): BrawlToolsClient {
  return {
    fetchRankedHistory: vi.fn(async () => null),
    fetchTrophySeasonHistory: vi.fn(async () => null),
    ...overrides,
  } as unknown as BrawlToolsClient;
}

describe('loadMeBrawlToolsView', () => {
  it('skips premium endpoints when no key is configured', async () => {
    const client = tools();

    await expect(
      loadMeBrawlToolsView('2C0Y', { tools: client, configured: false }),
    ).resolves.toBe(EMPTY_ME_BRAWLTOOLS_VIEW);
    expect(client.fetchRankedHistory).not.toHaveBeenCalled();
    expect(client.fetchTrophySeasonHistory).not.toHaveBeenCalled();
  });

  it('fills ranked and season history only when BrawlTools returns data', async () => {
    const ranked = { season: null, entries: 1, seasons: [], items: [] };
    const seasons = [{ trophySeason: 42, timestamp: 1, trophyStart: 100, trophyEnd: 150, push: 50 }];
    const client = tools({
      fetchRankedHistory: vi.fn(async () => ranked),
      fetchTrophySeasonHistory: vi.fn(async () => seasons),
    });

    const result = await loadMeBrawlToolsView('2C0Y', { tools: client, configured: true });

    expect(client.fetchRankedHistory).toHaveBeenCalledWith('2C0Y', { limit: 12 });
    expect(client.fetchTrophySeasonHistory).toHaveBeenCalledWith('2C0Y', { limit: 12 });
    expect(result).toEqual({ ranked, seasons, credited: true });
  });

  it('does not credit BrawlTools for empty history responses', async () => {
    const ranked = { season: null, entries: 0, seasons: [], items: [] };
    const client = tools({
      fetchRankedHistory: vi.fn(async () => ranked),
      fetchTrophySeasonHistory: vi.fn(async () => []),
    });

    await expect(
      loadMeBrawlToolsView('2C0Y', { tools: client, configured: true }),
    ).resolves.toEqual({ ranked, seasons: [], credited: false });
  });

  it('fails open when one or both BrawlTools calls reject', async () => {
    const client = tools({
      fetchRankedHistory: vi.fn(async () => {
        throw new Error('offline');
      }),
      fetchTrophySeasonHistory: vi.fn(async () => null),
    });

    await expect(
      loadMeBrawlToolsView('2C0Y', { tools: client, configured: true }),
    ).resolves.toEqual({
      ranked: null,
      seasons: null,
      credited: false,
    });
  });
});
