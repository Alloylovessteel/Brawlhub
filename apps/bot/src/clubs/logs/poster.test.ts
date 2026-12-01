import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const GUILD_ID = '123456789012345678';
const LOG_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CHANNEL_ID = '111111111111111222';
const TOKEN = 'discord-token-should-never-be-logged';
const SEASON_START = '2026-11-05T08:00:00.000Z';
const SEASON_END = '2026-12-03T08:00:00.000Z';
const NOV_22 = new Date('2026-11-22T00:00:00.000Z');

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  patch: vi.fn(),
  getBotConfig: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  service: {
    readClubLogGuildIds: vi.fn(),
    loadUndeliveredClubLogEvents: vi.fn(),
    markClubLogEventsDelivered: vi.fn(),
    loadClubLogs: vi.fn(),
    loadPostedClubLogDigestPosts: vi.fn(),
    rekeyClubLogDigestPost: vi.fn(),
    readPostedClubLogDigests: vi.fn(),
    claimClubLogDigestWindows: vi.fn(),
    advanceClubLogDigestClaim: vi.fn(),
    releaseClubLogDigestClaims: vi.fn(),
    markClubLogDigestClaimDelivered: vi.fn(),
    markClubLogDigestPosted: vi.fn(),
  },
  digest: { currentClubLogDigestBoundary: vi.fn(), dueClubLogDigests: vi.fn() },
  pageView: { loadClubLogView: vi.fn() },
  image: { buildClubLogEventImage: vi.fn(), buildClubLogDigestImage: vi.fn() },
  brawltools: { loadBrawlToolsClubLogView: vi.fn() },
  brawltoolsRefresh: {
    shouldRefreshBrawlToolsLive: vi.fn(),
    recordBrawlToolsLiveResult: vi.fn(),
  },
}));

vi.mock('discord.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('discord.js')>();
  return {
    ...actual,
    REST: class {
      setToken(): this {
        return this;
      }
      post(...args: unknown[]): Promise<unknown> {
        return mocks.post(...args);
      }
      patch(...args: unknown[]): Promise<unknown> {
        return mocks.patch(...args);
      }
    },
    Routes: {
      channelMessages: (channelId: string) => `channels/${channelId}/messages`,
      channelMessage: (channelId: string, messageId: string) =>
        `channels/${channelId}/messages/${messageId}`,
    },
  };
});
vi.mock('../../config', () => ({ getBotConfig: mocks.getBotConfig }));
vi.mock('@brawlhub/logging', () => ({ createLogger: () => mocks.logger }));
vi.mock('./service', () => mocks.service);
vi.mock('./digest', () => mocks.digest);
vi.mock('./page-view', () => mocks.pageView);
vi.mock('./image', () => mocks.image);
vi.mock('../brawltools-enrichment', () => mocks.brawltools);
vi.mock('./brawltools-refresh', () => mocks.brawltoolsRefresh);

import {
  refreshTodayClubLogDigest,
  runClubLogsPost,
  runClubLogDigests,
  startClubLogsSchedule,
} from './poster';
import type { ClubLogPeriod } from '../types';
import type { ClubLogGroup } from './types';
import type { ClubLogView } from '../types';

function group(period: ClubLogPeriod = 'today'): ClubLogGroup {
  return {
    log: {
      id: LOG_ID,
      guildId: GUILD_ID,
      clubId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      clubTag: 'ALPHA',
      clubName: 'Alpha',
      channelId: CHANNEL_ID,
      periods: [period],
    },
    events: [
      {
        kind: 'role',
        id: 'r1',
        clubId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        playerTag: 'PLAYER',
        playerName: 'Player',
        description: '#PLAYER role changed Member → Senior',
        detectedAt: '2026-11-20T12:00:00.000Z',
      },
    ],
    capacity: null,
  };
}

function log(periods: readonly ClubLogPeriod[] = ['today', 'week', 'season']) {
  return {
    id: LOG_ID,
    guildId: GUILD_ID,
    clubId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    clubTag: 'ALPHA',
    clubName: 'Alpha',
    channelId: CHANNEL_ID,
    periods,
  };
}

function view(period: ClubLogPeriod = 'today'): ClubLogView {
  return {
    club: {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      tag: 'ALPHA',
      name: 'Alpha',
      description: null,
      trophies: null,
      requiredTrophies: null,
      memberCount: null,
      lastSyncedAt: null,
    },
    period,
    rows: [],
    unavailable: 0,
    latestSnapshotAt: '2026-11-20T12:00:00.000Z',
    latestSyncAt: '2026-11-20T12:01:00.000Z',
  };
}

function viewWithMissingRow(): ClubLogView {
  return {
    ...view(),
    rows: [{
      rank: 1,
      member: {
        tag: '#PLAYER',
        name: 'Player',
        trophies: 0,
        role: null,
        playerId: null,
        highestTrophies: 0,
      },
      change: 0,
      unavailable: true,
    }],
    unavailable: 1,
  };
}

function boundaries() {
  return [
    {
      period: 'today' as const,
      periodKey: '2026-11-21',
      windowStart: new Date('2026-11-21T00:00:00.000Z'),
      windowEnd: new Date('2026-11-21T23:59:59.999Z'),
      label: 'Nov 21',
    },
  ];
}

function liveBoundary(now: Date = NOV_22) {
  const periodKey = now.toISOString().slice(0, 10);
  return {
    period: 'today' as const,
    periodKey,
    windowStart: new Date(`${periodKey}T00:00:00.000Z`),
    windowEnd: now,
    label: new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(now),
  };
}

beforeEach(() => {
  mocks.post.mockReset();
  mocks.post.mockResolvedValue({ id: 'message-1' });
  mocks.patch.mockReset();
  mocks.patch.mockResolvedValue({ id: 'message-1' });
  mocks.getBotConfig.mockReset();
  mocks.getBotConfig.mockReturnValue({
    token: TOKEN,
    seasonStartIso: SEASON_START,
    seasonEndIso: SEASON_END,
  });
  mocks.logger.info.mockReset();
  mocks.logger.warn.mockReset();
  mocks.logger.error.mockReset();
  mocks.service.readClubLogGuildIds.mockReset();
  mocks.service.readClubLogGuildIds.mockResolvedValue([GUILD_ID]);
  mocks.service.loadUndeliveredClubLogEvents.mockReset();
  mocks.service.loadUndeliveredClubLogEvents.mockResolvedValue([group()]);
  mocks.service.markClubLogEventsDelivered.mockReset();
  mocks.service.markClubLogEventsDelivered.mockResolvedValue(undefined);
  mocks.service.loadClubLogs.mockReset();
  mocks.service.loadClubLogs.mockResolvedValue([log()]);
  mocks.service.loadPostedClubLogDigestPosts.mockReset();
  mocks.service.loadPostedClubLogDigestPosts.mockImplementation(
    (_guildId: string, _period: string, periodKey: string) =>
      periodKey === '2026-11-21'
        ? [
            {
              logId: LOG_ID,
              period: 'today' as const,
              periodKey,
              channelId: CHANNEL_ID,
              messageId: 'message-1',
            },
          ]
        : [],
  );
  mocks.service.rekeyClubLogDigestPost.mockReset();
  mocks.service.rekeyClubLogDigestPost.mockResolvedValue(true);
  mocks.service.readPostedClubLogDigests.mockReset();
  mocks.service.readPostedClubLogDigests.mockResolvedValue(new Set<string>());
  mocks.service.claimClubLogDigestWindows.mockReset();
  mocks.service.claimClubLogDigestWindows.mockResolvedValue({
    claimId: 'claim-1',
    keys: new Set([`${LOG_ID}:today:2026-11-21`, `${LOG_ID}:today:2026-11-22`]),
  });
  mocks.service.advanceClubLogDigestClaim.mockReset();
  mocks.service.advanceClubLogDigestClaim.mockResolvedValue(true);
  mocks.service.releaseClubLogDigestClaims.mockReset();
  mocks.service.releaseClubLogDigestClaims.mockResolvedValue(undefined);
  mocks.service.markClubLogDigestClaimDelivered.mockReset();
  mocks.service.markClubLogDigestClaimDelivered.mockResolvedValue(undefined);
  mocks.service.markClubLogDigestPosted.mockReset();
  mocks.service.markClubLogDigestPosted.mockResolvedValue(undefined);
  mocks.digest.dueClubLogDigests.mockReset();
  mocks.digest.dueClubLogDigests.mockReturnValue(boundaries());
  mocks.digest.currentClubLogDigestBoundary.mockReset();
  mocks.digest.currentClubLogDigestBoundary.mockImplementation((now: Date) => liveBoundary(now));
  mocks.pageView.loadClubLogView.mockReset();
  mocks.pageView.loadClubLogView.mockResolvedValue({ kind: 'ok', value: view() });
  mocks.image.buildClubLogEventImage.mockReset();
  mocks.image.buildClubLogEventImage.mockResolvedValue(Buffer.from('fake-event-png'));
  mocks.image.buildClubLogDigestImage.mockReset();
  mocks.image.buildClubLogDigestImage.mockResolvedValue(Buffer.from('fake-digest-png'));
  mocks.brawltools.loadBrawlToolsClubLogView.mockReset();
  mocks.brawltools.loadBrawlToolsClubLogView.mockResolvedValue(null);
  mocks.brawltoolsRefresh.shouldRefreshBrawlToolsLive.mockReset();
  mocks.brawltoolsRefresh.shouldRefreshBrawlToolsLive.mockResolvedValue(true);
  mocks.brawltoolsRefresh.recordBrawlToolsLiveResult.mockReset();
  mocks.brawltoolsRefresh.recordBrawlToolsLiveResult.mockResolvedValue(undefined);
});

afterEach(() => {
  delete process.env.CLUB_LOGS_INTERVAL_MINUTES;
  vi.restoreAllMocks();
});

describe('runClubLogsPost', () => {
  it('does nothing without a Discord token', async () => {
    mocks.getBotConfig.mockReturnValue({ token: undefined });

    await runClubLogsPost();

    expect(mocks.service.readClubLogGuildIds).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('limits event posts to the requested guilds', async () => {
    mocks.service.readClubLogGuildIds.mockResolvedValue([GUILD_ID, '999999999999999999']);

    await runClubLogsPost([GUILD_ID]);

    expect(mocks.service.loadUndeliveredClubLogEvents).toHaveBeenCalledOnce();
    expect(mocks.service.loadUndeliveredClubLogEvents).toHaveBeenCalledWith(GUILD_ID);
  });

  it('ignores an overlapping event poll', async () => {
    let releaseFirstPoll!: (groups: ClubLogGroup[]) => void;
    mocks.service.loadUndeliveredClubLogEvents.mockImplementationOnce(
      () =>
        new Promise<ClubLogGroup[]>((resolve) => {
          releaseFirstPoll = resolve;
        }),
    );

    const first = runClubLogsPost();
    await vi.waitFor(() => expect(mocks.service.loadUndeliveredClubLogEvents).toHaveBeenCalledOnce());
    await runClubLogsPost();

    expect(mocks.post).not.toHaveBeenCalled();

    releaseFirstPoll([group()]);
    await first;
    expect(mocks.post).toHaveBeenCalledOnce();
  });

  it('posts one Members & Roles PNG and records the legacy today delivery', async () => {
    await runClubLogsPost();

    expect(mocks.pageView.loadClubLogView).not.toHaveBeenCalled();
    expect(mocks.image.buildClubLogEventImage).toHaveBeenCalledWith(
      { name: 'Alpha', tag: 'ALPHA' },
      group().events,
      null,
    );
    expect(mocks.post).toHaveBeenCalledOnce();
    const [route, request] = mocks.post.mock.calls[0] as [string, Record<string, unknown>];
    expect(route).toBe(`channels/${CHANNEL_ID}/messages`);
    const body = request['body'] as Record<string, unknown>;
    expect(body['content']).toBe('Alpha • Club Log / Members & Roles');
    expect(body['allowed_mentions']).toEqual({ parse: [] });
    const attachments = body['attachments'] as Array<Record<string, unknown>>;
    expect(attachments).toHaveLength(1);
    const filename = attachments[0]?.['filename'] as string;
    expect(filename).toMatch(/^club-log-alpha-changes-\d+\.png$/);
    const files = request['files'] as Array<Record<string, unknown>>;
    expect(files).toEqual([
      {
        key: 'files[0]',
        name: filename,
        data: Buffer.from('fake-event-png'),
        contentType: 'image/png',
      },
    ]);
    expect(mocks.service.markClubLogEventsDelivered).toHaveBeenCalledWith(GUILD_ID, [
      { logId: LOG_ID, period: 'today', kind: 'role', eventId: 'r1' },
    ]);
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  it('posts each club once even when it subscribes to multiple trophy periods', async () => {
    mocks.service.loadUndeliveredClubLogEvents.mockResolvedValue([
      group('today'),
      group('week'),
      group('season'),
    ]);

    await runClubLogsPost();

    expect(mocks.post).toHaveBeenCalledTimes(3);
    expect(mocks.service.markClubLogEventsDelivered).toHaveBeenCalledTimes(3);
    for (const call of mocks.service.markClubLogEventsDelivered.mock.calls) {
      expect(call[1]).toEqual([{ logId: LOG_ID, period: 'today', kind: 'role', eventId: 'r1' }]);
    }
  });

  it('marks only the clubs that posted successfully', async () => {
    mocks.service.loadUndeliveredClubLogEvents.mockResolvedValue([group(), group()]);
    mocks.post
      .mockResolvedValueOnce({ id: 'message-1' })
      .mockRejectedValueOnce(new Error('rate limited'));

    await runClubLogsPost();

    expect(mocks.post).toHaveBeenCalledTimes(2);
    expect(mocks.service.markClubLogEventsDelivered).toHaveBeenCalledOnce();
    expect(mocks.logger.warn).toHaveBeenCalledOnce();
  });

  it('leaves events undelivered and redacts the token when posting fails', async () => {
    mocks.post.mockRejectedValue(new Error(`REST failed with ${TOKEN}`));

    await runClubLogsPost();

    expect(mocks.service.markClubLogEventsDelivered).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledOnce();
    const warning = mocks.logger.warn.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(JSON.stringify(warning)).not.toContain(TOKEN);
    expect(warning['guildId']).toBe(GUILD_ID);
  });

  it('leaves events undelivered when rendering fails', async () => {
    mocks.image.buildClubLogEventImage.mockRejectedValue(new Error('render failed'));

    await runClubLogsPost();

    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.service.markClubLogEventsDelivered).not.toHaveBeenCalled();
  });
});

describe('runClubLogDigests', () => {
  it('does nothing without a Discord token', async () => {
    mocks.getBotConfig.mockReturnValue({ token: undefined });

    await runClubLogDigests(NOV_22);

    expect(mocks.digest.dueClubLogDigests).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('posts a trophy-only digest for each due subscribed window and records it once', async () => {
    await runClubLogDigests(NOV_22);

    expect(mocks.digest.dueClubLogDigests).toHaveBeenCalledWith(NOV_22, {
      seasonStartIso: SEASON_START,
      seasonEndIso: SEASON_END,
    });
    expect(mocks.service.claimClubLogDigestWindows).toHaveBeenCalledWith(
      GUILD_ID,
      [
        {
          logId: LOG_ID,
          period: 'today',
          periodKey: '2026-11-21',
          channelId: CHANNEL_ID,
        },
      ],
      { now: NOV_22 },
    );
    expect(mocks.pageView.loadClubLogView).toHaveBeenCalledWith({
      guildId: GUILD_ID,
      tag: 'ALPHA',
      period: 'today',
      now: new Date('2026-11-21T23:59:59.999Z'),
      asOf: new Date('2026-11-21T23:59:59.999Z'),
    });
    expect(mocks.image.buildClubLogDigestImage).toHaveBeenCalledWith(view(), 'Daily');
    expect(mocks.service.advanceClubLogDigestClaim.mock.calls).toEqual([
      [GUILD_ID, 'claim-1', `${LOG_ID}:today:2026-11-21`, 'reserved', 'loading'],
      [GUILD_ID, 'claim-1', `${LOG_ID}:today:2026-11-21`, 'loading', 'sending'],
    ]);
    expect(mocks.post).toHaveBeenCalledOnce();
    const [route, request] = mocks.post.mock.calls[0] as [string, Record<string, unknown>];
    expect(route).toBe(`channels/${CHANNEL_ID}/messages`);
    const body = request['body'] as Record<string, unknown>;
    expect(body['content']).toBe('Alpha • Club Log / Trophy Progression / Daily — Nov 21 (UTC)');
    expect(body['allowed_mentions']).toEqual({ parse: [] });
    expect(mocks.service.markClubLogDigestPosted).toHaveBeenCalledWith(GUILD_ID, [
      {
        logId: LOG_ID,
        period: 'today',
        periodKey: '2026-11-21',
        channelId: CHANNEL_ID,
        messageId: 'message-1',
      },
    ]);
  });

  it('posts a credited per-member BrawlTools PNG for a scheduled digest when available', async () => {
    const enriched = { ...view(), enrichedFromBrawlTools: true };
    mocks.brawltools.loadBrawlToolsClubLogView.mockResolvedValue(enriched);
    mocks.image.buildClubLogDigestImage.mockResolvedValue(Buffer.from('bt-member-png'));

    await runClubLogDigests(NOV_22);

    expect(mocks.brawltools.loadBrawlToolsClubLogView).toHaveBeenCalledWith(view(), {
      windowStart: new Date('2026-11-21T00:00:00.000Z'),
      windowEnd: new Date('2026-11-21T23:59:59.999Z'),
    });
    expect(mocks.image.buildClubLogDigestImage).toHaveBeenCalledWith(
      enriched,
      'Daily',
      'completed',
      'brawltools',
    );
    const [, request] = mocks.post.mock.calls[0] as [string, Record<string, unknown>];
    const body = request['body'] as Record<string, unknown>;
    expect(body['content']).toBe(
      'Alpha • Club Log / Trophy Progression / Daily — Nov 21 (UTC) • Image by BrawlTools',
    );
    const files = request['files'] as Array<Record<string, unknown>>;
    expect(files[0]?.['data']).toEqual(Buffer.from('bt-member-png'));
  });

  it('does not throttle enrichment of completed digest windows', async () => {
    mocks.brawltoolsRefresh.shouldRefreshBrawlToolsLive.mockResolvedValue(false);

    await runClubLogDigests(NOV_22);

    expect(mocks.brawltoolsRefresh.shouldRefreshBrawlToolsLive).not.toHaveBeenCalled();
    expect(mocks.brawltoolsRefresh.recordBrawlToolsLiveResult).not.toHaveBeenCalled();
    expect(mocks.brawltools.loadBrawlToolsClubLogView).toHaveBeenCalledOnce();
  });

  it('falls back to the local digest PNG when BrawlTools throws', async () => {
    mocks.brawltools.loadBrawlToolsClubLogView.mockRejectedValue(new Error('rate limited'));

    await runClubLogDigests(NOV_22);

    expect(mocks.image.buildClubLogDigestImage).toHaveBeenCalledWith(view(), 'Daily');
    const [, request] = mocks.post.mock.calls[0] as [string, Record<string, unknown>];
    const body = request['body'] as Record<string, unknown>;
    expect(body['content']).not.toContain('BrawlTools');
  });

  it('skips already-posted windows and periods the log does not subscribe to', async () => {
    mocks.service.readPostedClubLogDigests.mockResolvedValue(
      new Set([`${LOG_ID}:today:2026-11-21`]),
    );
    mocks.service.loadClubLogs.mockResolvedValue([log(['week'])]);
    mocks.digest.dueClubLogDigests.mockReturnValue(boundaries());

    await runClubLogDigests(NOV_22);

    expect(mocks.service.claimClubLogDigestWindows).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.service.markClubLogDigestPosted).not.toHaveBeenCalled();
  });

  it('posts the completed archive even when a live current-day digest exists', async () => {
    mocks.service.readPostedClubLogDigests.mockResolvedValue(
      new Set([`${LOG_ID}:today:2026-11-22`]),
    );

    await runClubLogDigests(NOV_22);

    expect(mocks.service.claimClubLogDigestWindows).toHaveBeenCalledWith(
      GUILD_ID,
      [
        {
          logId: LOG_ID,
          period: 'today',
          periodKey: '2026-11-21',
          channelId: CHANNEL_ID,
        },
      ],
      { now: NOV_22 },
    );
    expect(mocks.post).toHaveBeenCalledOnce();
    expect(mocks.service.markClubLogDigestPosted).toHaveBeenCalledWith(GUILD_ID, [
      {
        logId: LOG_ID,
        period: 'today',
        periodKey: '2026-11-21',
        channelId: CHANNEL_ID,
        messageId: 'message-1',
      },
    ]);
  });

  it('passes the completed season baseline and label to the season renderer', async () => {
    const seasonBoundary = {
      period: 'season' as const,
      periodKey: '2026-12-03',
      windowStart: new Date(SEASON_START),
      windowEnd: new Date('2026-12-03T07:59:59.999Z'),
      label: 'Nov 5 – Dec 2, 2026',
    };
    mocks.digest.dueClubLogDigests.mockReturnValue([seasonBoundary]);
    mocks.service.claimClubLogDigestWindows.mockResolvedValue({
      claimId: 'claim-season',
      keys: new Set([`${LOG_ID}:season:2026-12-03`]),
    });

    await runClubLogDigests(new Date('2026-12-04T00:00:00.000Z'));

    expect(mocks.pageView.loadClubLogView).toHaveBeenCalledWith({
      guildId: GUILD_ID,
      tag: 'ALPHA',
      period: 'season',
      now: seasonBoundary.windowEnd,
      asOf: seasonBoundary.windowEnd,
      seasonStartIso: SEASON_START,
    });
    expect(mocks.image.buildClubLogDigestImage).toHaveBeenCalledWith(view(), 'Season');
    expect(mocks.service.markClubLogDigestPosted).toHaveBeenCalledWith(GUILD_ID, [
      {
        logId: LOG_ID,
        period: 'season',
        periodKey: '2026-12-03',
        channelId: CHANNEL_ID,
        messageId: 'message-1',
      },
    ]);
  });

  it('keeps a sending claim when a post fails instead of risking a duplicate message', async () => {
    mocks.post.mockRejectedValue(new Error(`rate limited with ${TOKEN}`));

    await runClubLogDigests(NOV_22);

    expect(mocks.service.releaseClubLogDigestClaims).not.toHaveBeenCalled();
    expect(mocks.service.markClubLogDigestPosted).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledOnce();
    const warning = mocks.logger.warn.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(JSON.stringify(warning)).not.toContain(TOKEN);
    expect(warning['periodKey']).toBe('2026-11-21');
  });

  it('releases the claim when Discord definitively rejects the post', async () => {
    mocks.post.mockRejectedValue({ status: 403, code: 50001, message: 'Missing Access' });

    await runClubLogDigests(NOV_22);

    expect(mocks.service.releaseClubLogDigestClaims).toHaveBeenCalledWith(GUILD_ID, 'claim-1', [
      `${LOG_ID}:today:2026-11-21`,
    ]);
    expect(mocks.service.markClubLogDigestPosted).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledOnce();
    const warning = mocks.logger.warn.mock.calls[0]?.[0] as string;
    expect(warning).toContain('released for retry');
  });

  it('releases the claim when rendering fails before Discord is called', async () => {
    mocks.pageView.loadClubLogView.mockResolvedValue({ kind: 'unregistered', tag: 'ALPHA' });

    await runClubLogDigests(NOV_22);

    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.service.releaseClubLogDigestClaims).toHaveBeenCalledWith(GUILD_ID, 'claim-1', [
      `${LOG_ID}:today:2026-11-21`,
    ]);
    expect(mocks.service.markClubLogDigestPosted).not.toHaveBeenCalled();
  });

  it('does not post when the claim cannot advance to sending', async () => {
    mocks.service.advanceClubLogDigestClaim
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    await runClubLogDigests(NOV_22);

    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.service.releaseClubLogDigestClaims).toHaveBeenCalledWith(GUILD_ID, 'claim-1', [
      `${LOG_ID}:today:2026-11-21`,
    ]);
    expect(mocks.logger.warn).toHaveBeenCalledOnce();
  });

  it('does not post or render a window it did not win', async () => {
    mocks.service.claimClubLogDigestWindows.mockResolvedValue({
      claimId: 'claim-lost',
      keys: new Set<string>(),
    });

    await runClubLogDigests(NOV_22);

    expect(mocks.pageView.loadClubLogView).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.service.markClubLogDigestPosted).not.toHaveBeenCalled();
    expect(mocks.service.releaseClubLogDigestClaims).not.toHaveBeenCalled();
  });

  it('persists the known message ID when the Discord post succeeded but the ledger write failed', async () => {
    mocks.service.markClubLogDigestPosted.mockRejectedValue(new Error('ledger down'));

    await runClubLogDigests(NOV_22);

    expect(mocks.post).toHaveBeenCalledOnce();
    expect(mocks.service.releaseClubLogDigestClaims).not.toHaveBeenCalled();
    expect(mocks.service.markClubLogDigestClaimDelivered).toHaveBeenCalledWith(GUILD_ID, 'claim-1', [
      {
        logId: LOG_ID,
        period: 'today',
        periodKey: '2026-11-21',
        channelId: CHANNEL_ID,
        messageId: 'message-1',
      },
    ]);
    expect(mocks.logger.warn).toHaveBeenCalledOnce();
    const warning = mocks.logger.warn.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(warning['keys']).toEqual([`${LOG_ID}:today:2026-11-21`]);
  });

  it('still keeps the claim when persisting the recovered message ID fails', async () => {
    mocks.service.markClubLogDigestPosted.mockRejectedValue(new Error('ledger down'));
    mocks.service.markClubLogDigestClaimDelivered.mockRejectedValue(new Error('sentinel down'));

    await runClubLogDigests(NOV_22);

    expect(mocks.post).toHaveBeenCalledOnce();
    expect(mocks.service.releaseClubLogDigestClaims).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledTimes(2);
  });

  it('does nothing when no window is due', async () => {
    mocks.digest.dueClubLogDigests.mockReturnValue([]);

    await runClubLogDigests(NOV_22);

    expect(mocks.service.readClubLogGuildIds).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
  });
});

describe('refreshTodayClubLogDigest', () => {
  it('edits the digest as a live current-day view using fresh snapshots', async () => {
    const sourcePost = {
      logId: LOG_ID,
      period: 'today' as const,
      periodKey: '2026-11-21',
      channelId: CHANNEL_ID,
      messageId: 'message-1',
    };

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.service.loadPostedClubLogDigestPosts).toHaveBeenCalledWith(
      GUILD_ID,
      'today',
      '2026-11-22',
    );
    expect(mocks.service.loadPostedClubLogDigestPosts).toHaveBeenCalledWith(
      GUILD_ID,
      'today',
      '2026-11-21',
    );
    expect(mocks.pageView.loadClubLogView).toHaveBeenCalledWith({
      guildId: GUILD_ID,
      tag: 'ALPHA',
      period: 'today',
      now: NOV_22,
      asOf: NOV_22,
    });
    expect(mocks.image.buildClubLogDigestImage).toHaveBeenCalledWith(view(), 'Daily', 'live');
    expect(mocks.service.rekeyClubLogDigestPost).toHaveBeenCalledWith(
      GUILD_ID,
      sourcePost,
      '2026-11-22',
    );
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.patch).toHaveBeenCalledOnce();
    const [route, request] = mocks.patch.mock.calls[0] as [string, Record<string, unknown>];
    expect(route).toBe(`channels/${CHANNEL_ID}/messages/message-1`);
    const body = request['body'] as Record<string, unknown>;
    expect(body['content']).toBe(
      'Alpha • Club Log / Trophy Progression / Daily / current UTC day — Nov 22 (UTC)',
    );
    expect(body['allowed_mentions']).toEqual({ parse: [] });
    const attachments = body['attachments'] as Array<Record<string, unknown>>;
    expect(attachments).toHaveLength(1);
    const filename = attachments[0]?.['filename'] as string;
    expect(filename).toMatch(/^club-log-alpha-today-2026-11-22-live-\d+\.png$/);
    const files = request['files'] as Array<Record<string, unknown>>;
    expect(files).toEqual([
      {
        key: 'files[0]',
        name: filename,
        data: Buffer.from('fake-digest-png'),
        contentType: 'image/png',
      },
    ]);
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  it('uses a credited per-member BrawlTools PNG for the live daily refresh when available', async () => {
    const enriched = { ...view(), enrichedFromBrawlTools: true };
    mocks.brawltools.loadBrawlToolsClubLogView.mockResolvedValue(enriched);
    mocks.image.buildClubLogDigestImage.mockResolvedValue(Buffer.from('bt-live-member-png'));

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.brawltools.loadBrawlToolsClubLogView).toHaveBeenCalledWith(view(), {
      windowStart: liveBoundary(NOV_22).windowStart,
      windowEnd: NOV_22,
    });
    expect(mocks.image.buildClubLogDigestImage).toHaveBeenCalledWith(
      enriched,
      'Daily',
      'live',
      'brawltools',
    );
    const [, request] = mocks.patch.mock.calls[0] as [string, Record<string, unknown>];
    const body = request['body'] as Record<string, unknown>;
    expect(body['content']).toBe(
      'Alpha • Club Log / Trophy Progression / Daily / current UTC day — Nov 22 (UTC) • Image by BrawlTools',
    );
    const files = request['files'] as Array<Record<string, unknown>>;
    expect(files[0]?.['data']).toEqual(Buffer.from('bt-live-member-png'));
  });

  it('throttles live BrawlTools enrichment and renders the official local view', async () => {
    mocks.brawltoolsRefresh.shouldRefreshBrawlToolsLive.mockResolvedValue(false);

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.brawltoolsRefresh.shouldRefreshBrawlToolsLive).toHaveBeenCalledWith('ALPHA');
    expect(mocks.brawltools.loadBrawlToolsClubLogView).not.toHaveBeenCalled();
    expect(mocks.brawltoolsRefresh.recordBrawlToolsLiveResult).not.toHaveBeenCalled();
    expect(mocks.image.buildClubLogDigestImage).toHaveBeenCalledWith(view(), 'Daily', 'live');
    const [, request] = mocks.patch.mock.calls[0] as [string, Record<string, unknown>];
    const body = request['body'] as Record<string, unknown>;
    expect(body['content']).toBe(
      'Alpha • Club Log / Trophy Progression / Daily / current UTC day — Nov 22 (UTC)',
    );
  });

  it('records a successful live lookup so the club gets the long cooldown', async () => {
    mocks.pageView.loadClubLogView.mockResolvedValue({ kind: 'ok', value: viewWithMissingRow() });
    mocks.brawltools.loadBrawlToolsClubLogView.mockResolvedValue({
      ...viewWithMissingRow(),
      enrichedFromBrawlTools: true,
    });

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.brawltoolsRefresh.recordBrawlToolsLiveResult).toHaveBeenCalledWith(
      'ALPHA',
      'success',
    );
  });

  it('records a failed live lookup so only the short retry cooldown applies', async () => {
    mocks.pageView.loadClubLogView.mockResolvedValue({ kind: 'ok', value: viewWithMissingRow() });
    mocks.brawltools.loadBrawlToolsClubLogView.mockRejectedValue(new Error('rate limited'));

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.brawltoolsRefresh.recordBrawlToolsLiveResult).toHaveBeenCalledWith(
      'ALPHA',
      'failure',
    );
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  it('does not record an attempt when every local delta is already known', async () => {
    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.brawltoolsRefresh.shouldRefreshBrawlToolsLive).toHaveBeenCalledWith('ALPHA');
    expect(mocks.brawltoolsRefresh.recordBrawlToolsLiveResult).not.toHaveBeenCalled();
  });

  it('stages a refresh claim and only rekeys after Discord accepts the edit', async () => {
    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.service.claimClubLogDigestWindows).toHaveBeenCalledWith(
      GUILD_ID,
      [{
        logId: LOG_ID,
        period: 'today',
        periodKey: '2026-11-22',
        channelId: CHANNEL_ID,
      }],
      { now: NOV_22 },
    );
    expect(mocks.service.advanceClubLogDigestClaim.mock.calls).toEqual([
      [GUILD_ID, 'claim-1', `${LOG_ID}:today:2026-11-22`, 'reserved', 'loading'],
      [GUILD_ID, 'claim-1', `${LOG_ID}:today:2026-11-22`, 'loading', 'sending'],
    ]);
    const patchOrder = mocks.patch.mock.invocationCallOrder[0];
    const rekeyOrder = mocks.service.rekeyClubLogDigestPost.mock.invocationCallOrder[0];
    expect(patchOrder).toBeDefined();
    expect(rekeyOrder).toBeDefined();
    expect(patchOrder).toBeLessThan(rekeyOrder as number);
  });

  it('does not rekey or repost after a definitive PATCH rejection', async () => {
    mocks.patch.mockRejectedValue({ status: 403, code: 50001, message: 'Missing Access' });

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.service.rekeyClubLogDigestPost).not.toHaveBeenCalled();
    expect(mocks.service.markClubLogDigestPosted).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.service.releaseClubLogDigestClaims).toHaveBeenCalledWith(
      GUILD_ID,
      'claim-1',
      [`${LOG_ID}:today:2026-11-22`],
    );
  });

  it('posts a replacement and records its ID when the old message is unknown', async () => {
    mocks.patch.mockRejectedValue({ code: 10008, status: 404, message: 'Unknown Message' });
    mocks.post.mockResolvedValue({ id: 'message-replacement' });

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.post).toHaveBeenCalledOnce();
    const [route, request] = mocks.post.mock.calls[0] as [string, Record<string, unknown>];
    expect(route).toBe(`channels/${CHANNEL_ID}/messages`);
    expect((request['body'] as Record<string, unknown>)['allowed_mentions']).toEqual({ parse: [] });
    expect(mocks.service.rekeyClubLogDigestPost).toHaveBeenCalledWith(
      GUILD_ID,
      {
        logId: LOG_ID,
        period: 'today' as const,
        periodKey: '2026-11-21',
        channelId: CHANNEL_ID,
        messageId: 'message-1',
      },
      '2026-11-22',
    );
    expect(mocks.service.markClubLogDigestPosted).toHaveBeenCalledWith(GUILD_ID, [
      {
        logId: LOG_ID,
        period: 'today' as const,
        periodKey: '2026-11-22',
        channelId: CHANNEL_ID,
        messageId: 'message-replacement',
      },
    ]);
  });

  it('patches an already-rekeyed message without moving the ledger row again', async () => {
    mocks.service.loadPostedClubLogDigestPosts.mockImplementation(
      (_guildId: string, _period: string, periodKey: string) =>
        periodKey === '2026-11-22'
          ? [
              {
                logId: LOG_ID,
                period: 'today' as const,
                periodKey,
                channelId: CHANNEL_ID,
                messageId: 'message-live',
              },
            ]
          : [],
    );

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.patch).toHaveBeenCalledOnce();
    const [route] = mocks.patch.mock.calls[0] as [string];
    expect(route).toBe(`channels/${CHANNEL_ID}/messages/message-live`);
    expect(mocks.service.rekeyClubLogDigestPost).not.toHaveBeenCalled();
  });

  it('prefers the current-day row when both ledger keys exist', async () => {
    mocks.service.loadPostedClubLogDigestPosts.mockImplementation(
      (_guildId: string, _period: string, periodKey: string) => [
        {
          logId: LOG_ID,
          period: 'today' as const,
          periodKey,
          channelId: CHANNEL_ID,
          messageId: periodKey === '2026-11-22' ? 'message-live' : 'message-old',
        },
      ],
    );

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.patch).toHaveBeenCalledOnce();
    const [route] = mocks.patch.mock.calls[0] as [string];
    expect(route).toBe(`channels/${CHANNEL_ID}/messages/message-live`);
    expect(mocks.service.rekeyClubLogDigestPost).not.toHaveBeenCalled();
  });

  it('does nothing when no daily digest has been posted', async () => {
    mocks.service.loadPostedClubLogDigestPosts.mockResolvedValue([]);

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.patch).not.toHaveBeenCalled();
    expect(mocks.pageView.loadClubLogView).not.toHaveBeenCalled();
  });

  it('keeps the edited message when the current-day ledger key is occupied', async () => {
    mocks.service.rekeyClubLogDigestPost.mockResolvedValue(false);

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.patch).toHaveBeenCalledOnce();
    expect(mocks.service.rekeyClubLogDigestPost).toHaveBeenCalledWith(
      GUILD_ID,
      {
        logId: LOG_ID,
        period: 'today' as const,
        periodKey: '2026-11-21',
        channelId: CHANNEL_ID,
        messageId: 'message-1',
      },
      '2026-11-22',
    );
    expect(mocks.logger.warn).toHaveBeenCalledOnce();
    const warning = mocks.logger.warn.mock.calls[0]?.[0] as string;
    expect(warning).toContain('ledger key is occupied');
  });

  it('does not rekey or patch when fresh data cannot be rendered', async () => {
    mocks.pageView.loadClubLogView.mockResolvedValue({ kind: 'unregistered', tag: 'ALPHA' });

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.service.rekeyClubLogDigestPost).not.toHaveBeenCalled();
    expect(mocks.patch).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledOnce();
  });

  it('only refreshes logs subscribed to today', async () => {
    mocks.service.loadClubLogs.mockResolvedValue([log(['week', 'season'])]);

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.patch).not.toHaveBeenCalled();
    expect(mocks.image.buildClubLogDigestImage).not.toHaveBeenCalled();
  });

  it('redacts the token when Discord rejects the refresh', async () => {
    mocks.patch.mockRejectedValue(new Error(`rate limited with ${TOKEN}`));

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledOnce();
    const warning = mocks.logger.warn.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(JSON.stringify(warning)).not.toContain(TOKEN);
  });

  it('does nothing without a Discord token', async () => {
    mocks.getBotConfig.mockReturnValue({ token: undefined });

    await refreshTodayClubLogDigest(GUILD_ID, NOV_22);

    expect(mocks.service.loadPostedClubLogDigestPosts).not.toHaveBeenCalled();
    expect(mocks.patch).not.toHaveBeenCalled();
  });
});

describe('startClubLogsSchedule', () => {
  it('polls events and digests independently and can be stopped', () => {
    process.env.CLUB_LOGS_INTERVAL_MINUTES = '2';
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');

    const stop = startClubLogsSchedule();

    expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 20_000);
    expect(intervalSpy).toHaveBeenCalledWith(expect.any(Function), 120_000);
    expect(intervalSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);
    stop();
    expect(clearTimeoutSpy).toHaveBeenCalledOnce();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
  });

  it('clamps invalid event intervals to 1..1440 minutes', () => {
    process.env.CLUB_LOGS_INTERVAL_MINUTES = '99999';
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');

    const stop = startClubLogsSchedule();

    expect(intervalSpy).toHaveBeenCalledWith(expect.any(Function), 1440 * 60_000);
    stop();
  });
});
