import { describe, expect, it, vi } from 'vitest';
import {
  fetchBrawlToolsClubChart,
  fetchBrawlToolsClubDigestImage,
  fetchBrawlToolsClubImage,
  loadBrawlToolsClubLogView,
  loadClubHistoryContext,
  loadClubLogContext,
} from './brawltools-enrichment.js';
import type { ClubLogView } from './types.js';

const NOW = new Date('2026-11-30T12:00:00.000Z');
const DAY = Math.floor(NOW.getTime() / 1000 / 86_400) * 86_400;

function tools(overrides: Record<string, unknown> = {}) {
  return {
    fetchClubHistory: vi.fn(async () => null),
    fetchClubLog: vi.fn(async () => null),
    fetchClubChart: vi.fn(async () => null),
    fetchClubImage: vi.fn(async () => null),
    fetchPlayerHistory: vi.fn(async () => null),
    ...overrides,
  };
}

describe('club BrawlTools enrichment', () => {
  it('formats recent club history without replacing stored values', async () => {
    const client = tools({
      fetchClubHistory: vi.fn(async () => [
        {
          timestamp: DAY + 3600,
          trophies: 123_456,
          threeVsThreeWins: 10,
          soloWins: 2,
          duoWins: 3,
          members: 28,
          vices: 2,
          elders: 4,
        },
        {
          timestamp: DAY - 3 * 86_400,
          trophies: 120_000,
          threeVsThreeWins: null,
          soloWins: null,
          duoWins: null,
          members: 27,
          vices: null,
          elders: null,
        },
      ]),
    });

    const context = await loadClubHistoryContext('#ABC', '30d', {
      tools: client,
      now: NOW,
    });

    expect(client.fetchClubHistory).toHaveBeenCalledWith('#ABC', 30);
    expect(context).toContain('BrawlTools context');
    expect(context).toContain('2026-11-30');
    expect(context).toContain('123,456 trophies');
    expect(context).toContain('28 members');
  });

  it('formats club-log events with mention-safe names', async () => {
    const client = tools({
      fetchClubLog: vi.fn(async () => [
        {
          type: 'memberJoin',
          timestamp: DAY + 7200,
          playerTag: 'ABC123',
          playerName: '@everyone Shelly',
          role: 'member',
          joined: true,
        },
      ]),
    });

    const context = await loadClubLogContext('#ABC', 'today', {
      tools: client,
      now: NOW,
    });

    expect(client.fetchClubLog).toHaveBeenCalledWith('#ABC', 50);
    expect(context).not.toContain('@everyone');
    expect(context).toContain('joined');
    expect(context).toContain('(member)');
  });

  it('fails open when BrawlTools throws', async () => {
    const client = tools({
      fetchClubHistory: vi.fn(async () => {
        throw new Error('rate limited');
      }),
      fetchClubLog: vi.fn(async () => {
        throw new Error('quota');
      }),
      fetchClubChart: vi.fn(async () => {
        throw new Error('timeout');
      }),
      fetchClubImage: vi.fn(async () => {
        throw new Error('timeout');
      }),
    });

    await expect(loadClubHistoryContext('#ABC', 'all', { tools: client })).resolves.toBeNull();
    await expect(loadClubLogContext('#ABC', 'week', { tools: client })).resolves.toBeNull();
    await expect(fetchBrawlToolsClubChart('#ABC', 3, { tools: client })).resolves.toBeNull();
    await expect(fetchBrawlToolsClubImage('#ABC', 1, { tools: client })).resolves.toBeNull();
    await expect(
      fetchBrawlToolsClubDigestImage('#ABC', {
        windowStart: new Date('2026-11-23T00:00:00.000Z'),
        windowEnd: new Date('2026-11-29T23:59:59.999Z'),
      }, { tools: client }),
    ).resolves.toBeNull();
  });

  it('requests a bounded BrawlTools trophy chart for a scheduled digest window', async () => {
    const client = tools({
      fetchClubChart: vi.fn(async () => Buffer.from('bt-chart')),
    });

    const image = await fetchBrawlToolsClubDigestImage('#ABC', {
      windowStart: new Date('2026-11-23T00:00:00.000Z'),
      windowEnd: new Date('2026-11-29T23:59:59.999Z'),
    }, { tools: client });

    expect(image).toEqual(Buffer.from('bt-chart'));
    expect(client.fetchClubChart).toHaveBeenCalledWith('#ABC', 1, {
      from: '23.11.2026',
      to: '29.11.2026',
    });
  });

  it('keeps every roster member and marks missing BrawlTools deltas unavailable', async () => {
    const start = Date.parse('2026-11-23T00:00:00.000Z') / 1000;
    const end = Date.parse('2026-11-29T23:59:59.999Z') / 1000;
    const client = tools({
      fetchPlayerHistory: vi.fn(async (tag: string) =>
        tag === 'AAA'
          ? [
              { timestamp: end - 60, trophies: 51_950 },
              { timestamp: start + 60, trophies: 52_000 },
              { timestamp: start - 60, trophies: 52_000 },
            ]
          : null,
      ),
    });
    const view: ClubLogView = {
      club: {
        id: 'club-id',
        tag: '2QQ2VP2R9',
        name: 'Kuromi Gang',
        description: null,
        trophies: null,
        requiredTrophies: null,
        memberCount: 2,
        lastSyncedAt: null,
      },
      period: 'week',
      rows: [
        {
          rank: 1,
          member: {
            tag: 'AAA',
            name: 'Alpha',
            trophies: 52_250,
            role: 'member',
            playerId: null,
            highestTrophies: null,
          },
          change: 0,
          unavailable: true,
        },
        {
          rank: 2,
          member: {
            tag: 'BBB',
            name: 'Beta',
            trophies: 40_000,
            role: 'senior',
            playerId: null,
            highestTrophies: null,
          },
          change: 0,
          unavailable: true,
        },
      ],
      unavailable: 2,
      latestSnapshotAt: null,
      latestSyncAt: null,
    };

    const enriched = await loadBrawlToolsClubLogView(view, {
      windowStart: new Date(start * 1000),
      windowEnd: new Date(Math.floor(end) * 1000),
    }, { tools: client });

    expect(client.fetchPlayerHistory).toHaveBeenCalledWith('AAA', 200);
    expect(client.fetchPlayerHistory).toHaveBeenCalledWith('BBB', 200);
    expect(enriched).not.toBeNull();
    expect(enriched!.rows).toHaveLength(2);
    expect(enriched!.rows.map((row) => row.member.tag)).toEqual(['AAA', 'BBB']);
    expect(enriched!.rows[0]?.change).toBe(-50);
    expect(enriched!.rows[0]?.rank).toBe(1);
    expect(enriched!.rows[1]?.unavailable).toBe(true);
    expect(enriched!.unavailable).toBe(1);
    expect(enriched!.enrichedFromBrawlTools).toBe(true);
  });

  it('leaves a delta unavailable when BrawlTools points are too far from the window', async () => {
    const start = Date.parse('2026-11-23T00:00:00.000Z');
    const end = Date.parse('2026-11-23T23:59:59.000Z');
    const client = tools({
      fetchPlayerHistory: vi.fn(async () => [
        { timestamp: start / 1000 - 3 * 3600, trophies: 100 },
        { timestamp: end / 1000 - 3 * 3600, trophies: 120 },
      ]),
    });
    const view: ClubLogView = {
      club: {
        id: 'club-id',
        tag: '2QQ2VP2R9',
        name: 'Kuromi Gang',
        description: null,
        trophies: null,
        requiredTrophies: null,
        memberCount: 1,
        lastSyncedAt: null,
      },
      period: 'today',
      rows: [
        {
          rank: 1,
          member: {
            tag: 'AAA',
            name: 'Alpha',
            trophies: 120,
            role: 'member',
            playerId: null,
            highestTrophies: null,
          },
          change: 0,
          unavailable: true,
        },
      ],
      unavailable: 1,
      latestSnapshotAt: null,
      latestSyncAt: null,
    };

    await expect(
      loadBrawlToolsClubLogView(
        view,
        { windowStart: new Date(start), windowEnd: new Date(end) },
        { tools: client },
      ),
    ).resolves.toBeNull();
  });

  it('keeps stored deltas authoritative and skips BrawlTools when nothing is missing', async () => {
    const client = tools();
    const view: ClubLogView = {
      club: {
        id: 'club-id',
        tag: '2QQ2VP2R9',
        name: 'Kuromi Gang',
        description: null,
        trophies: null,
        requiredTrophies: null,
        memberCount: 1,
        lastSyncedAt: null,
      },
      period: 'week',
      rows: [
        {
          rank: 1,
          member: {
            tag: 'AAA',
            name: 'Alpha',
            trophies: 52_250,
            role: 'member',
            playerId: null,
            highestTrophies: null,
          },
          change: 42,
          unavailable: false,
        },
      ],
      unavailable: 0,
      latestSnapshotAt: null,
      latestSyncAt: null,
    };

    const enriched = await loadBrawlToolsClubLogView(
      view,
      {
        windowStart: new Date('2026-11-23T00:00:00.000Z'),
        windowEnd: new Date('2026-11-29T23:59:59.999Z'),
      },
      { tools: client },
    );

    expect(enriched).toBe(view);
    expect(client.fetchPlayerHistory).not.toHaveBeenCalled();
  });

  it('returns null when no member has a usable BrawlTools delta', async () => {
    const view: ClubLogView = {
      club: {
        id: 'club-id',
        tag: '2QQ2VP2R9',
        name: 'Kuromi Gang',
        description: null,
        trophies: null,
        requiredTrophies: null,
        memberCount: 1,
        lastSyncedAt: null,
      },
      period: 'week',
      rows: [
        {
          rank: 1,
          member: {
            tag: 'AAA',
            name: 'Alpha',
            trophies: 52_250,
            role: 'member',
            playerId: null,
            highestTrophies: null,
          },
          change: 0,
          unavailable: true,
        },
      ],
      unavailable: 1,
      latestSnapshotAt: null,
      latestSyncAt: null,
    };

    await expect(
      loadBrawlToolsClubLogView(view, {
        windowStart: new Date('2026-11-23T00:00:00.000Z'),
        windowEnd: new Date('2026-11-29T23:59:59.999Z'),
      }, { tools: tools() }),
    ).resolves.toBeNull();
  });
});
