import { describe, expect, it, vi } from 'vitest';
import {
  EMPTY_ME_BRAWLTOOLS_VIEW,
  EMPTY_ME_CLASSIC_TOOLS_VIEW,
  loadMeBrawlToolsView,
  loadMeClassicToolsView,
} from './brawltools-enrichment.js';
import type { BrawlToolsClient } from '../brawltools/client.js';

function tools(overrides: Partial<BrawlToolsClient> = {}): BrawlToolsClient {
  return {
    fetchPlayerSummary: vi.fn(async () => null),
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

describe('loadMeClassicToolsView', () => {
  it('skips the summary endpoint when no key is configured', async () => {
    const client = tools();

    await expect(
      loadMeClassicToolsView('2C0Y', { tools: client, configured: false }),
    ).resolves.toBe(EMPTY_ME_CLASSIC_TOOLS_VIEW);
    expect(client.fetchPlayerSummary).not.toHaveBeenCalled();
  });

  it('returns the summary so the embed can decide whether to credit it', async () => {
    const summary = {
      tag: '2C0Y',
      name: 'Alpha',
      trophies: 100,
      highestTrophies: 200,
      totalPrestigeLevel: null,
      rankedPoints: null,
      highestSeasonRankedPoints: null,
      highestRankedPoints: null,
      seasonHighestTrophies: null,
      expLevel: null,
      creationYear: 2021,
      playedHours: 700.5,
      soloVictories: null,
      duoVictories: null,
      threeVsThreeVictories: null,
      highestWinStreak: null,
      masteryPoints: null,
      recordRank: null,
      recordPoints: null,
      isQualifiedFromChampionshipChallenge: null,
      fameTierName: null,
      famePoints: null,
      club: null,
      brawlers: [],
    };
    const client = tools({ fetchPlayerSummary: vi.fn(async () => summary) });

    await expect(
      loadMeClassicToolsView('2C0Y', { tools: client, configured: true }),
    ).resolves.toEqual({ summary });
    expect(client.fetchPlayerSummary).toHaveBeenCalledWith('2C0Y');
  });

  it('fails open when the summary request rejects', async () => {
    const client = tools({
      fetchPlayerSummary: vi.fn(async () => {
        throw new Error('offline');
      }),
    });

    await expect(
      loadMeClassicToolsView('2C0Y', { tools: client, configured: true }),
    ).resolves.toBe(EMPTY_ME_CLASSIC_TOOLS_VIEW);
  });
});
