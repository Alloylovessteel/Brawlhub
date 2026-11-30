import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  service: {
    loadPlayerProfile: vi.fn(),
    loadPlayerBrawlers: vi.fn(),
    loadPlayerHistory: vi.fn(),
  },
  brawltools: {
    createBrawlToolsClient: vi.fn(),
  },
  utils: {
    replyPlayerLookupFailure: vi.fn(),
    respondWithPlayerChoices: vi.fn(),
  },
}));

vi.mock('../players/service.js', () => mocks.service);
vi.mock('../brawltools/client.js', () => mocks.brawltools);
vi.mock('./player-utils.js', () => mocks.utils);

import {
  handlePlayerBestPerformance,
  handlePlayerPushStats,
  handlePlayerRankedHistory,
  handlePlayerTrophySeasons,
} from './player-insights.js';

function interaction(tag = '#2c0y') {
  return {
    guildId: 'guild-1',
    user: { id: 'user-1' },
    options: { getString: vi.fn(() => tag) },
    deferReply: vi.fn(async () => undefined),
    editReply: vi.fn(async () => undefined),
  };
}

function tools(overrides: Record<string, unknown> = {}) {
  const client = {
    fetchRankedHistory: vi.fn(async () => null),
    fetchTrophySeasonHistory: vi.fn(async () => null),
    fetchPushStats: vi.fn(async () => null),
    ...overrides,
  };
  mocks.brawltools.createBrawlToolsClient.mockReturnValue(client);
  return client;
}

function embedValue(payload: Record<string, unknown>, fieldIndex = 0): string {
  const embed = (payload.embeds as { toJSON: () => Record<string, unknown> }[])[0]?.toJSON();
  const fields = embed?.fields as { value: string }[] | undefined;
  return fields?.[fieldIndex]?.value ?? '';
}

function embedFooter(payload: Record<string, unknown>): string {
  const embed = (payload.embeds as { toJSON: () => Record<string, unknown> }[])[0]?.toJSON();
  return (embed?.footer as { text: string } | undefined)?.text ?? '';
}

const PROFILE = {
  kind: 'ok',
  value: {
    player: {
      tag: '2C0Y',
      name: 'Alpha',
      trophies: 10_000,
      highestTrophies: 12_000,
      fame: 500,
      rankedElo: 9_000,
    },
    brawlers: [{ name: 'Shelly', trophies: 500, highestTrophies: 600 }],
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.service.loadPlayerProfile.mockResolvedValue(PROFILE);
  mocks.service.loadPlayerBrawlers.mockResolvedValue({
    kind: 'ok',
    value: { brawlers: [{ id: 16000000, name: 'Shelly' }] },
  });
  mocks.service.loadPlayerHistory.mockResolvedValue({
    kind: 'ok',
    value: {
      points: [
        { capturedAt: '2026-11-20T10:00:00.000Z', trophies: 9_000 },
        { capturedAt: '2026-11-21T10:00:00.000Z', trophies: 9_500 },
      ],
    },
  });
  tools();
});

describe('/player BrawlTools insights', () => {
  it('shows ranked seasons and recent points from BrawlTools', async () => {
    const client = tools({
      fetchRankedHistory: vi.fn(async () => ({
        season: null,
        entries: 2,
        seasons: [
          {
            season: 151,
            entries: 22,
            firstTimestamp: 1_795_107_600,
            lastTimestamp: 1_795_971_600,
            start: { rank: 14, points: 5_249 },
            end: { rank: 15, points: 5_924 },
            highest: { rank: 16, points: 6_381 },
          },
        ],
        items: [
          { timestamp: 1_795_971_600, season: 151, rank: 15, points: 5_924, trophies: 9_900 },
        ],
      })),
    });
    const mock = interaction();

    await handlePlayerRankedHistory(mock as never);

    const payload = (mock.editReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(client.fetchRankedHistory).toHaveBeenCalledWith('#2c0y', { limit: 20 });
    expect(embedValue(payload)).toContain('Season 151');
    expect(embedValue(payload)).toContain('Rank 15');
    expect(embedFooter(payload)).toContain('BrawlTools');
    expect(payload.allowedMentions).toEqual({ parse: [] });
  });

  it('falls back to stored trophy snapshots for ranked history', async () => {
    const mock = interaction();

    await handlePlayerRankedHistory(mock as never);

    const payload = (mock.editReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(embedValue(payload)).toContain('2026-11-21');
    expect(embedFooter(payload)).toContain('Stored BrawlHub data');
  });

  it('shows trophy-season pushes from BrawlTools', async () => {
    tools({
      fetchTrophySeasonHistory: vi.fn(async () => [
        {
          trophySeason: 55,
          timestamp: 1_793_858_472,
          trophyStart: 8_6475,
          trophyEnd: 89_158,
          push: 2_683,
        },
      ]),
    });
    const mock = interaction();

    await handlePlayerTrophySeasons(mock as never);

    const payload = (mock.editReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(embedValue(payload)).toContain('Trophy season 55');
    expect(embedFooter(payload)).toContain('BrawlTools');
  });

  it('maps BrawlTools brawler ids to official names for push stats', async () => {
    tools({
      fetchPushStats: vi.fn(async () => [
        { id: 16000000, trophies: 1_388, highestTrophies: 1_418 },
      ]),
    });
    const mock = interaction();

    await handlePlayerPushStats(mock as never);

    const payload = (mock.editReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(embedValue(payload)).toContain('Shelly');
    expect(embedValue(payload)).toContain('1,418 peak');
    expect(embedFooter(payload)).toContain('BrawlTools');
  });

  it('summarises best performance from stored brawlers when BrawlTools is unavailable', async () => {
    const mock = interaction();

    await handlePlayerBestPerformance(mock as never);

    const payload = (mock.editReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(embedValue(payload)).toContain('Shelly');
    expect(embedValue(payload, 1)).toContain('12,000');
    expect(embedFooter(payload)).toContain('Stored BrawlHub data');
  });

  it('renders single bullets and keeps large ranked fields within Discord limits', async () => {
    const seasons = Array.from({ length: 40 }, (_, index) => ({
      season: 151 - index,
      entries: 22,
      firstTimestamp: 1_795_107_600,
      lastTimestamp: 1_795_971_600,
      start: { rank: 14, points: 5_249 },
      end: { rank: 15, points: 5_924 },
      highest: { rank: 16, points: 6_381 },
    }));
    const items = Array.from({ length: 40 }, (_, index) => ({
      timestamp: 1_795_971_600 + index,
      season: 151,
      rank: 15,
      points: 5_924,
      trophies: 9_900,
    }));
    tools({
      fetchRankedHistory: vi.fn(async () => ({ season: null, entries: 80, seasons, items })),
    });
    const mock = interaction();

    await handlePlayerRankedHistory(mock as never);

    const payload = (mock.editReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    const embed = (payload.embeds as { toJSON: () => Record<string, unknown> }[])[0]?.toJSON();
    const fields = embed?.fields as { value: string }[];
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) {
      expect(field.value.length).toBeLessThanOrEqual(1024);
      expect(field.value).not.toContain('• •');
    }
  });

  it('marks positive trophy deltas with an explicit plus sign', async () => {
    tools({
      fetchTrophySeasonHistory: vi.fn(async () => [
        {
          trophySeason: 55,
          timestamp: 1_793_858_472,
          trophyStart: 86_475,
          trophyEnd: 89_158,
          push: 2_683,
        },
      ]),
    });
    const mock = interaction();

    await handlePlayerTrophySeasons(mock as never);

    const payload = (mock.editReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(embedValue(payload)).toContain('(+2,683)');
  });
});
