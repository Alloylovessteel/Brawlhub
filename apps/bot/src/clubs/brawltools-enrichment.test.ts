import { describe, expect, it, vi } from 'vitest';
import {
  fetchBrawlToolsClubChart,
  fetchBrawlToolsClubImage,
  loadClubHistoryContext,
  loadClubLogContext,
} from './brawltools-enrichment.js';

const NOW = new Date('2026-11-30T12:00:00.000Z');
const DAY = Math.floor(NOW.getTime() / 1000 / 86_400) * 86_400;

function tools(overrides: Record<string, unknown> = {}) {
  return {
    fetchClubHistory: vi.fn(async () => null),
    fetchClubLog: vi.fn(async () => null),
    fetchClubChart: vi.fn(async () => null),
    fetchClubImage: vi.fn(async () => null),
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
  });
});
